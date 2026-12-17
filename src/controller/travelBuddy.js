import TravelBuddy from "../model/travelBuddy.js";
import User from "../model/user.js";
import mongoose from "mongoose";
import TravelBuddyRequest from "../model/travelBuddyRequest.js";
import { createNotificationService } from "../service/notification.js";
import { emitNotification } from "../../socket.js";
import { getProfileImageSignedUrl } from "./s3Controller.js";
import { findAnyUserTripConflict } from "../service/bookride.js";

const getUserId = (req) =>
  req.user?._id || req.user?.id || req.user?.userId || req.userId;

const attachProfileImageUrl = async (user) => {
  if (!user || typeof user !== "object") return user;
  const data = typeof user.toObject === "function" ? user.toObject() : { ...user };
  if (!data.profileImage) {
    return { ...data, profileImageUrl: null };
  }
  try {
    return {
      ...data,
      profileImageUrl: await getProfileImageSignedUrl(data.profileImage),
    };
  } catch (err) {
    console.error("[travelBuddy] Failed to sign profile image:", err.message);
    return { ...data, profileImageUrl: null };
  }
};

const autoCompleteExpiredTrips = async (userId) => {
  const now = new Date();
  const candidates = await TravelBuddy.find({
    status: { $in: ["OPEN", "MATCHED"] },
    createdBy: userId,
  }).select("_id flights");
  const expiredIds = candidates
    .filter((t) => {
      const last = t.flights?.[t.flights.length - 1];
      if (!last?.arrivalTime) return false;
      return new Date(last.arrivalTime) <= now;
    })
    .map((t) => t._id);
  if (expiredIds.length) {
    await TravelBuddy.updateMany(
      { _id: { $in: expiredIds }, status: { $in: ["OPEN", "MATCHED"] } },
      { $set: { status: "COMPLETED" } }
    );
  }
};

/* ★ Travel Buddy window helper — same logic as service/bookride.js */
const getTripWindowMs = (flights) => {
  const arr = Array.isArray(flights) ? flights : [];
  if (!arr.length) return null;
  const start = new Date(arr[0]?.departureTime).getTime();
  const end = new Date(arr[arr.length - 1]?.arrivalTime).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end };
};

const HOUR = 3600000;
const requestable = (trip) => {
  const win = getTripWindowMs(trip.flights);
  return trip.status === "OPEN" && win && win.start >= Date.now() + HOUR;
};
const checkWindow = (flights, hours) => {
  const win = getTripWindowMs(flights);
  if (!win || !flights.every((f, i) => {
    const start = new Date(f.departureTime).getTime();
    const end = new Date(f.arrivalTime).getTime();
    return Number.isFinite(start) && end > start && (!i || start >= new Date(flights[i-1].arrivalTime).getTime());
  })) return "Invalid flight times.";
  if (win.start < Date.now() + hours * HOUR) return `Departure must be at least ${hours} hour(s) away.`;
  return null;
};
const checkConflict = async (userId, flights, excludeTripId) => {
  const win = getTripWindowMs(flights);
  const query = { createdBy: userId, status: { $in: ["OPEN", "MATCHED"] } };
  if (excludeTripId) query._id = { $ne: excludeTripId };
  const trips = await TravelBuddy.find(query).select("flights").lean();
  if (trips.some(t => { const w = getTripWindowMs(t.flights); return w && win.start < w.end && win.end > w.start; })) return "This trip overlaps with an existing trip.";
  return findAnyUserTripConflict({ userId, proposedStartMs: win.start, proposedEndMs: win.end, excludeTripId });
};

/* ─────────────── Create ─────────────── */
export const createTrip = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId || !mongoose.isValidObjectId(userId)) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }
    const body = req.body || {};

    const timeError = checkWindow(body.flights, 3);
    if (timeError) return res.status(400).json({ success: false, message: timeError });
    const conflict = await checkConflict(userId, body.flights);
    if (conflict) return res.status(409).json({ success: false, message: conflict });

    const payload = {
      role: body.role,
      flights: body.flights,
      relationship: body.role === "parent" ? body.relationship : undefined,
      ageBand: body.role === "parent" ? body.ageBand : undefined,
      languages: body.languages,
      help: body.help,
      pickup: body.pickup,
      status: "OPEN",
      matchedWith: null,
      isRequestSubmission: false,
    };
    const newTrip = await TravelBuddy.create({ ...payload, createdBy: userId });
    return res.status(201).json({ success: true, data: newTrip });
  } catch (error) {
    console.error("Create Trip Error:", error);
    return res.status(400).json({ success: false, message: error.message || "Unable to create trip." });
  }
};

/* ─────────────── My Trips ─────────────── */
export const getMyTrips = async (req, res) => {
  try {
    const userId = getUserId(req);
    if (!userId) return res.status(401).json({ success: false, message: "Authentication required." });

    await autoCompleteExpiredTrips(userId);

    const trips = await TravelBuddy.find({ createdBy: userId })
      .populate("createdBy", "firstName lastName profileImage ratingAvg ratingCount")
      .sort({ createdAt: -1 })
      .lean();

    const tripsWithUrls = await Promise.all(
      trips.map(async (trip) => ({
        ...trip,
        createdBy: await attachProfileImageUrl(trip.createdBy),
      }))
    );

    return res.status(200).json({ success: true, data: tripsWithUrls });
  } catch (error) {
    console.error("getMyTrips Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* ─────────────── Flight helpers ─────────────── */
const normalizeFlightValue = (v) => String(v || "").trim().toUpperCase().replace(/\s+/g, "");
const getFinalFlight = (trip) =>
  Array.isArray(trip?.flights) && trip.flights.length ? trip.flights[trip.flights.length - 1] : null;

const isSameDepartureDate = (a, b) => {
  if (!a?.departureTime || !b?.departureTime) return false;
  const d1 = new Date(a.departureTime);
  const d2 = new Date(b.departureTime);
  if (isNaN(d1) || isNaN(d2)) return false;
  return d1.toISOString().slice(0, 10) === d2.toISOString().slice(0, 10);
};

const getSharedFlight = (a, b) => {
  for (const f1 of a.flights || []) {
    for (const f2 of b.flights || []) {
      if (
        normalizeFlightValue(f1.airline) === normalizeFlightValue(f2.airline) &&
        normalizeFlightValue(f1.flightNumber) === normalizeFlightValue(f2.flightNumber) &&
        isSameDepartureDate(f1, f2)
      ) return f1;
    }
  }
  return null;
};

/* Every trip id that has ever been a request submission. */
const getAllSubmittedTripIds = async () => {
  const ids = await TravelBuddyRequest.distinct("submittedTripId", {});
  return ids.filter(Boolean);
};

/* Submission ids that were explicitly published by the requester (rejected + publishOnReject: true). */
const getPublishedSubmittedTripIds = async () => {
  const ids = await TravelBuddyRequest.distinct("submittedTripId", {
    status: "REJECTED",
    publishOnReject: true,
  });
  return ids.filter(Boolean);
};

/* A trip is publicly visible if it's not a submission at all, OR it's a published submission. */
const buildPublicTripFilter = (allSubmittedTripIds, publishedSubmittedIds) => ({
  $or: [
    { _id: { $nin: allSubmittedTripIds } },
    { _id: { $in: publishedSubmittedIds } },
  ],
});

/* ─────────────── Matches ─────────────── */
export const getMatches = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = getUserId(req);
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, message: "Invalid trip ID" });
    if (!userId || !mongoose.isValidObjectId(userId)) return res.status(401).json({ success: false, message: "Authentication required" });

    const trip = await TravelBuddy.findOne({ _id: id, createdBy: userId }).lean();
    if (!trip) return res.status(404).json({ success: false, message: "Trip not found" });
    if (!requestable(trip)) return res.status(409).json({ success: false, message: "Matching is closed." });
    if (!Array.isArray(trip.flights) || trip.flights.length === 0) return res.status(400).json({ success: false, message: "This trip has no flight segments" });

    const oppositeRole = trip.role === "parent" ? "companion" : "parent";
    const allSubmittedTripIds = await getAllSubmittedTripIds();
    const publishedSubmittedIds = await getPublishedSubmittedTripIds();

    const isOwnTripSubmitted = allSubmittedTripIds.some((t) => String(t) === String(trip._id));
    const isOwnTripPublished = publishedSubmittedIds.some((t) => String(t) === String(trip._id));
    if (isOwnTripSubmitted && !isOwnTripPublished) {
      return res.status(403).json({ success: false, message: "This submitted offer is private until it is published or approved." });
    }

    const candidates = await TravelBuddy.find({
      $and: [
        { _id: { $ne: trip._id } },
        { createdBy: { $ne: userId } },
        { role: oppositeRole },
        { status: "OPEN" },
        buildPublicTripFilter(allSubmittedTripIds, publishedSubmittedIds),
      ],
    }).select("role flights languages help createdAt status").lean();

    const tier1 = [], tier2 = [];
    const formatMatch = (candidate, tier, sharedFlight = null) => {
      const last = getFinalFlight(candidate);
      return {
        id: String(candidate._id),
        tripId: String(candidate._id),
        role: candidate.role,
        tier,
        tierLabel: tier === 1 ? "Tier 1: Same flight" : "Tier 2: Same arrival airport",
        route: last ? `${candidate.flights[0].fromCode} → ${last.toCode}` : "",
        flightNumber: sharedFlight?.flightNumber || null,
        arrivalAirport: last?.toCode || null,
        arrivalTime: last?.arrivalTime || null,
        languages: candidate.languages || [],
        help: candidate.help || [],
        note: tier === 1 ? "This member shares a flight with your trip." : "This member may be able to meet at the arrival airport.",
        name: "Saathi member",
        initials: "S",
      };
    };

    const ownLast = getFinalFlight(trip);
    if (!ownLast?.arrivalTime || !ownLast?.toCode) {
      return res.status(400).json({ success: false, message: "The final flight segment is missing arrival details" });
    }
    const ownArrival = new Date(ownLast.arrivalTime);
    const fourHrs = 4 * 60 * 60 * 1000;

    for (const cand of candidates) {
      if (!cand.flights?.length || !requestable(cand)) continue;
      const shared = getSharedFlight(trip, cand);
      if (shared) {
        tier1.push(formatMatch(cand, 1, shared));
        continue;
      }
      const cLast = getFinalFlight(cand);
      if (!cLast?.toCode || !cLast?.arrivalTime) continue;
      if (normalizeFlightValue(cLast.toCode) !== normalizeFlightValue(ownLast.toCode)) continue;
      const cArrival = new Date(cLast.arrivalTime);
      if (Number.isNaN(cArrival.getTime())) continue;
      if (Math.abs(cArrival.getTime() - ownArrival.getTime()) <= fourHrs) {
        tier2.push(formatMatch(cand, 2));
      }
    }

    return res.status(200).json({
      success: true,
      data: { tripId: String(trip._id), tier1, tier2, totalMatches: tier1.length + tier2.length },
    });
  } catch (error) {
    console.error("getMatches Error:", error);
    return res.status(500).json({ success: false, message: "Unable to find matching trips" });
  }
};

/* ─────────────── Browse All Trips ─────────────── */
export const getAllTrips = async (req, res) => {
  try {
    const { search, role } = req.query;
    const userId = getUserId(req);

    const allSubmittedTripIds = await getAllSubmittedTripIds();
    const publishedSubmittedIds = await getPublishedSubmittedTripIds();

    const and = [
      { status: "OPEN" },
      { "flights.0.departureTime": { $gte: new Date(Date.now() + HOUR) } },
      { createdBy: { $ne: userId } },
      buildPublicTripFilter(allSubmittedTripIds, publishedSubmittedIds),
    ];

    if (role && ["parent", "companion"].includes(role)) {
      and.push({ role });
    }

    if (search) {
      const esc = String(search).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const rx = new RegExp(esc, "i");
      and.push({
        $or: [
          { "flights.flightNumber": rx },
          { "flights.airline": rx },
          { "flights.fromCode": rx },
          { "flights.toCode": rx },
        ],
      });
    }

    const query = { $and: and };

    const trips = await TravelBuddy.find(query)
      .populate("createdBy", "firstName lastName profileImage languages ratingAvg ratingCount")
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    let myTrip = null;
    if (userId) {
      myTrip = await TravelBuddy.findOne({ createdBy: userId, status: "OPEN" }).lean();
    }
    if (myTrip?.flights?.length) {
      const myNums = myTrip.flights.map((f) => f.flightNumber);
      trips.sort((a, b) => {
        const aM = a.flights?.some((f) => myNums.includes(f.flightNumber));
        const bM = b.flights?.some((f) => myNums.includes(f.flightNumber));
        if (aM && !bM) return -1;
        if (!aM && bM) return 1;
        return new Date(b.createdAt) - new Date(a.createdAt);
      });
    }

    const tripsWithUrls = await Promise.all(
      trips.map(async (trip) => ({
        ...trip,
        createdBy: await attachProfileImageUrl(trip.createdBy),
      }))
    );

    return res.status(200).json({ success: true, data: tripsWithUrls });
  } catch (error) {
    console.error("getAllTrips Error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* ─────────────── Notify helper ─────────────── */
const notifyUser = async ({ userId, actorId, type, title, message, data }) => {
  try {
    const notification = await createNotificationService({
      userId, actorId, type, title, message, data,
    });
    emitNotification(String(userId), {
      _id: String(notification._id),
      userId: String(userId),
      actorId: String(actorId),
      type, title, message,
      data: { ...data, _id: String(notification._id) },
      isRead: false,
      createdAt: notification.createdAt,
    });
  } catch (err) {
    console.error("Travel Buddy notification error:", err);
  }
};

/* ─────────────── Create request ─────────────── */
export const createTravelBuddyRequest = async (req, res) => {
  const userId = getUserId(req);
  let submittedTrip = null;
  try {
    if (!userId || !mongoose.isValidObjectId(userId)) return res.status(401).json({ success: false, message: "Authentication required." });
    const { targetTripId, trip: tripPayload, contactConsent, publishOnReject } = req.body || {};
    if (contactConsent !== true) return res.status(400).json({ success: false, message: "You must agree to contact sharing before sending this request." });
    if (!mongoose.isValidObjectId(targetTripId) || !tripPayload || typeof tripPayload !== "object") {
      return res.status(400).json({ success: false, message: "A valid target trip and submitted trip are required." });
    }

    const targetTrip = await TravelBuddy.findById(targetTripId);
    if (!targetTrip) return res.status(404).json({ success: false, message: "The original trip was not found." });
    if (String(targetTrip.createdBy) === String(userId)) return res.status(400).json({ success: false, message: "You cannot request approval for your own trip." });
    if (targetTrip.status !== "OPEN") return res.status(409).json({ success: false, message: "This trip is no longer open for requests." });

    const expectedRole = targetTrip.role === "parent" ? "companion" : "parent";
    if (tripPayload.role !== expectedRole) return res.status(400).json({ success: false, message: `The submitted trip must use the ${expectedRole} role.` });

    const priorRequest = await TravelBuddyRequest.findOne({
      targetTripId: targetTrip._id,
      requesterId: userId,
      status: { $in: ["PENDING", "ACCEPTED", "REJECTED"] },
    });

    if (priorRequest) {
      const statusLabel =
        priorRequest.status === "PENDING"
          ? "pending"
          : priorRequest.status === "ACCEPTED"
            ? "already approved"
            : "declined";
      return res.status(409).json({
        success: false,
        message:
          priorRequest.status === "REJECTED"
            ? "This trip already declined your request. You cannot send another one."
            : `You already have a ${statusLabel} request for this trip.`,
        data: priorRequest,
      });
    }

    if (!requestable(targetTrip)) return res.status(409).json({ success: false, message: "Requests close one hour before departure." });
    const timeError = checkWindow(tripPayload.flights, 1);
    if (timeError) return res.status(400).json({ success: false, message: timeError });
    const conflict = await checkConflict(userId, tripPayload.flights);
    if (conflict) return res.status(409).json({ success: false, message: conflict });

    const safe = {
      role: tripPayload.role,
      flights: tripPayload.flights,
      relationship: tripPayload.role === "parent" ? tripPayload.relationship : undefined,
      ageBand: tripPayload.role === "parent" ? tripPayload.ageBand : undefined,
      languages: tripPayload.languages,
      help: tripPayload.help,
      pickup: tripPayload.pickup,
      status: "OPEN",
      matchedWith: null,
      // ★ isRequestSubmission must be true so it's excluded from Browse by default.
      isRequestSubmission: true,
    };

    submittedTrip = await TravelBuddy.create({ ...safe, createdBy: userId });

    let request;
    try {
      request = await TravelBuddyRequest.create({
        targetTripId: targetTrip._id,
        submittedTripId: submittedTrip._id,
        requesterId: userId,
        recipientId: targetTrip.createdBy,
        requesterContactConsent: true,
        requesterConsentAt: new Date(),
        recipientContactConsent: false,
        recipientConsentAt: null,
        status: "PENDING",
        publishOnReject: publishOnReject === true,
      });
    } catch (err) {
      await TravelBuddy.findByIdAndDelete(submittedTrip._id);
      throw err;
    }

    const requester = await User.findById(userId).select("firstName lastName").lean();
    const requesterName = [requester?.firstName, requester?.lastName].filter(Boolean).join(" ") || "A Saathi member";

    await notifyUser({
      userId: targetTrip.createdBy,
      actorId: userId,
      type: "travel_buddy_request",
      title: "New Travel Buddy request",
      message: `${requesterName} wants to connect with your trip. Review their request.`,
      data: {
        requestId: String(request._id),
        targetTripId: String(targetTrip._id),
        submittedTripId: String(submittedTrip._id),
        requesterId: String(userId),
      },
    });

    return res.status(201).json({ success: true, message: "Your request has been sent for approval.", data: { request, submittedTrip } });
  } catch (error) {
    console.error("Create Travel Buddy Request Error:", error);
    return res.status(500).json({ success: false, message: "Unable to submit the Travel Buddy request." });
  }
};

/* ─────────────── Received / Sent ─────────────── */
export const getReceivedTravelBuddyRequests = async (req, res) => {
  const userId = getUserId(req);
  try {
    if (!userId) return res.status(401).json({ success: false, message: "Authentication required." });
    const requests = await TravelBuddyRequest.find({ recipientId: userId })
      .populate("requesterId", "firstName lastName profileImage")
      .populate("targetTripId")
      .populate("submittedTripId")
      .sort({ createdAt: -1 })
      .lean();

    const requestsWithUrls = await Promise.all(
      requests.map(async (reqDoc) => ({
        ...reqDoc,
        requesterId: await attachProfileImageUrl(reqDoc.requesterId),
      }))
    );

    return res.status(200).json({ success: true, data: requestsWithUrls });
  } catch (error) {
    console.error("getReceivedTravelBuddyRequests Error:", error);
    return res.status(500).json({ success: false, message: "Unable to fetch received requests." });
  }
};

export const getSentTravelBuddyRequests = async (req, res) => {
  const userId = getUserId(req);
  try {
    if (!userId) return res.status(401).json({ success: false, message: "Authentication required." });
    const requests = await TravelBuddyRequest.find({ requesterId: userId })
      .populate("recipientId", "firstName lastName profileImage")
      .populate("targetTripId")
      .populate("submittedTripId")
      .sort({ createdAt: -1 })
      .lean();

    const requestsWithUrls = await Promise.all(
      requests.map(async (reqDoc) => ({
        ...reqDoc,
        recipientId: await attachProfileImageUrl(reqDoc.recipientId),
      }))
    );

    return res.status(200).json({ success: true, data: requestsWithUrls });
  } catch (error) {
    console.error("getSentTravelBuddyRequests Error:", error);
    return res.status(500).json({ success: false, message: "Unable to fetch sent requests." });
  }
};

/* ─────────────── Respond (accept / reject) ─────────────── */
export const respondToTravelBuddyRequest = async (req, res) => {
  const userId = getUserId(req);
  const { id } = req.params;
  const action = String(req.body?.action || "").toLowerCase();
  const contactConsent = req.body?.contactConsent === true;

  try {
    if (!userId || !mongoose.isValidObjectId(userId)) return res.status(401).json({ success: false, message: "Authentication required." });
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, message: "Invalid request ID." });
    if (!["accept", "reject"].includes(action)) return res.status(400).json({ success: false, message: "Action must be accept or reject." });
    if (action === "accept" && !contactConsent) return res.status(400).json({ success: false, message: "You must agree to contact sharing before approving this request." });

    const request = await TravelBuddyRequest.findOne({ _id: id, recipientId: userId });
    if (!request) return res.status(404).json({ success: false, message: "Request not found for this account." });
    if (request.status !== "PENDING") return res.status(409).json({ success: false, message: "This request has already been processed." });

    const targetTrip = await TravelBuddy.findOne({ _id: request.targetTripId, createdBy: userId, status: "OPEN" });
    const submittedTrip = await TravelBuddy.findOne({ _id: request.submittedTripId, createdBy: request.requesterId, status: "OPEN" });

    if (!targetTrip || !submittedTrip) return res.status(409).json({ success: false, message: "One of the trips is no longer open." });

    if (action === "accept" && (!requestable(targetTrip) || !requestable(submittedTrip))) return res.status(409).json({ success: false, message: "Trip request window has closed." });

    if (action === "reject") {
      const rejected = await TravelBuddyRequest.findOneAndUpdate(
        { _id: id, recipientId: userId, status: "PENDING" },
        { $set: { status: "REJECTED", respondedAt: new Date() } },
        { new: true }
      );
      if (!rejected) return res.status(409).json({ success: false, message: "This request was already processed." });

      await TravelBuddy.findByIdAndUpdate(rejected.submittedTripId, {
        $set: { status: "CANCELLED", matchedWith: null },
      });

      await notifyUser({
        userId: request.requesterId, actorId: userId,
        type: "travel_buddy_request_rejected",
        title: "Travel Buddy request declined",
        message: "Your Travel Buddy request was declined. It has been moved to your History.",
        data: { requestId: String(request._id), targetTripId: String(request.targetTripId), submittedTripId: String(request.submittedTripId) },
      });
      return res.status(200).json({ success: true, message: "Request rejected.", data: rejected });
    }

    const accepted = await TravelBuddyRequest.findOneAndUpdate(
      { _id: id, recipientId: userId, status: "PENDING", requesterContactConsent: true },
      {
        $set: {
          status: "ACCEPTED",
          respondedAt: new Date(),
          recipientContactConsent: true,
          recipientConsentAt: new Date(),
        },
      },
      { new: true }
    );
    if (!accepted) return res.status(409).json({ success: false, message: "The request was already processed or requester consent is missing." });

    const updatedTarget = await TravelBuddy.findOneAndUpdate(
      { _id: targetTrip._id, createdBy: userId, status: "OPEN" },
      { $set: { status: "MATCHED", matchedWith: request.requesterId } },
      { new: true }
    );
    const updatedSubmitted = await TravelBuddy.findOneAndUpdate(
      { _id: submittedTrip._id, createdBy: request.requesterId, status: "OPEN" },
      { $set: { status: "MATCHED", matchedWith: userId } },
      { new: true }
    );

    if (!updatedTarget || !updatedSubmitted) {
      await Promise.all([
        TravelBuddy.findOneAndUpdate({ _id: targetTrip._id, status: "MATCHED", matchedWith: request.requesterId }, { $set: { status: "OPEN", matchedWith: null } }),
        TravelBuddy.findOneAndUpdate({ _id: submittedTrip._id, status: "MATCHED", matchedWith: userId }, { $set: { status: "OPEN", matchedWith: null } }),
        TravelBuddyRequest.findOneAndUpdate({ _id: id, status: "ACCEPTED" }, { $set: { status: "PENDING", respondedAt: null, recipientContactConsent: false, recipientConsentAt: null } }),
      ]);
      return res.status(409).json({ success: false, message: "A trip changed while processing. Refresh and try again." });
    }

    await TravelBuddyRequest.updateMany(
      { targetTripId: targetTrip._id, _id: { $ne: request._id }, status: "PENDING" },
      { $set: { status: "REJECTED", respondedAt: new Date() } }
    );

    const otherPending = await TravelBuddyRequest.find({
      targetTripId: targetTrip._id,
      _id: { $ne: request._id },
      status: "REJECTED",
    }).lean();
    if (otherPending.length) {
      await TravelBuddy.updateMany(
        { _id: { $in: otherPending.map((r) => r.submittedTripId) } },
        { $set: { status: "CANCELLED", matchedWith: null } }
      );
    }

    await notifyUser({
      userId: request.requesterId, actorId: userId,
      type: "travel_buddy_request_accepted",
      title: "Travel Buddy request approved",
      message: "Your Travel Buddy request was approved.",
      data: { requestId: String(request._id), targetTripId: String(request.targetTripId), submittedTripId: String(request.submittedTripId) },
    });

    return res.status(200).json({
      success: true,
      message: "Request approved. The trips are now matched.",
      data: { request: accepted, targetTrip: updatedTarget, submittedTrip: updatedSubmitted },
    });
  } catch (error) {
    console.error("Respond to Travel Buddy Request Error:", error);
    return res.status(500).json({ success: false, message: "Unable to process the Travel Buddy request." });
  }
};

/* ─────────────── Contact / accepted details ─────────────── */
export const getTravelBuddyRequestContact = async (req, res) => {
  const userId = getUserId(req);
  const { id } = req.params;
  try {
    if (!userId || !mongoose.isValidObjectId(userId)) return res.status(401).json({ success: false, message: "Authentication required." });
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, message: "Invalid request ID." });

    const request = await TravelBuddyRequest.findOne({
      _id: id, status: "ACCEPTED",
      requesterContactConsent: true, recipientContactConsent: true,
      $or: [{ requesterId: userId }, { recipientId: userId }],
    }).lean();
    if (!request) return res.status(403).json({ success: false, message: "Contact details are available only after both members consent and the request is approved." });

    const otherUserId = String(request.requesterId) === String(userId) ? request.recipientId : request.requesterId;
    const contact = await User.findById(otherUserId)
      .select("firstName lastName profileImage mobile messageNumber isMessageApproved")
      .lean();
    if (!contact) return res.status(404).json({ success: false, message: "Member not found." });

    const contactWithUrl = await attachProfileImageUrl(contact);

    return res.status(200).json({
      success: true,
      data: {
        firstName: contactWithUrl.firstName,
        lastName: contactWithUrl.lastName,
        profileImage: contactWithUrl.profileImage,
        profileImageUrl: contactWithUrl.profileImageUrl,
        mobile: contactWithUrl.isMessageApproved ? contactWithUrl.mobile : null,
        messageNumber: contactWithUrl.isMessageApproved ? contactWithUrl.messageNumber : null,
        isMessageApproved: Boolean(contactWithUrl.isMessageApproved),
      },
    });
  } catch (error) {
    console.error("getTravelBuddyRequestContact Error:", error);
    return res.status(500).json({ success: false, message: "Unable to retrieve contact details." });
  }
};

export const getTripById = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { id } = req.params;
    if (!userId) return res.status(401).json({ success: false, message: "Authentication required." });
    if (!mongoose.isValidObjectId(id)) return res.status(400).json({ success: false, message: "Invalid trip ID." });

    const trip = await TravelBuddy.findOne({ _id: id, createdBy: userId }).lean();
    if (!trip) return res.status(404).json({ success: false, message: "Trip not found." });
    return res.status(200).json({ success: true, data: trip });
  } catch (error) {
    console.error("getTripById failed:", error);
    return res.status(500).json({ success: false, message: "Unable to load trip." });
  }
};

export const getAcceptedTripDetails = async (req, res) => {
  try {
    const userId = getUserId(req);
    const { tripId } = req.params;
    if (!userId) return res.status(401).json({ success: false, message: "Authentication required." });
    if (!mongoose.isValidObjectId(tripId)) return res.status(400).json({ success: false, message: "Invalid trip ID." });

    const request = await TravelBuddyRequest.findOne({
      status: "ACCEPTED",
      $or: [{ targetTripId: tripId }, { submittedTripId: tripId }],
      $and: [{ $or: [{ requesterId: userId }, { recipientId: userId }] }],
    }).lean();
    if (!request) return res.status(404).json({ success: false, message: "No accepted trip was found for this account." });

    const [targetTrip, submittedTrip] = await Promise.all([
      TravelBuddy.findById(request.targetTripId).lean(),
      TravelBuddy.findById(request.submittedTripId).lean(),
    ]);
    if (!targetTrip || !submittedTrip) return res.status(404).json({ success: false, message: "Matched trip details could not be found." });

    const otherUserId = String(request.requesterId) === String(userId) ? request.recipientId : request.requesterId;
    const otherTraveller = await User.findById(otherUserId)
      .select("name fullName firstName lastName phone mobile email profileImage")
      .lean();

    const otherTravellerWithUrl = otherTraveller
      ? await attachProfileImageUrl(otherTraveller)
      : null;

    return res.status(200).json({
      success: true,
      data: {
        requestId: String(request._id),
        targetTrip,
        submittedTrip,
        otherTraveller: otherTravellerWithUrl ? {
          name: otherTravellerWithUrl.name || otherTravellerWithUrl.fullName || [otherTravellerWithUrl.firstName, otherTravellerWithUrl.lastName].filter(Boolean).join(" ") || "Travel Buddy",
          phone: otherTravellerWithUrl.phone || otherTravellerWithUrl.mobile || "",
          email: otherTravellerWithUrl.email || "",
          profileImage: otherTravellerWithUrl.profileImage || null,
          profileImageUrl: otherTravellerWithUrl.profileImageUrl || null,
        } : null,
      },
    });
  } catch (error) {
    console.error("getAcceptedTripDetails failed:", error);
    return res.status(500).json({ success: false, message: "Unable to load accepted trip details." });
  }
};

/* ─────────────── Update trip (OPEN only, full edit) ─────────────── */
export const updateTrip = async (req, res) => {
  const userId = getUserId(req);
  const { id } = req.params;

  try {
    if (!userId || !mongoose.isValidObjectId(userId)) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid trip ID." });
    }

    const trip = await TravelBuddy.findById(id);
    if (!trip) {
      return res.status(404).json({ success: false, message: "Trip not found." });
    }
    if (String(trip.createdBy) !== String(userId)) {
      return res.status(403).json({ success: false, message: "You can only edit your own trips." });
    }
    if (trip.status !== "OPEN") {
      return res.status(409).json({
        success: false,
        message: "This trip can no longer be edited because it is already matched or cancelled.",
      });
    }
    if (trip.isRequestSubmission) {
      return res.status(400).json({ success: false, message: "Submitted trips cannot be edited here." });
    }

    const body = req.body || {};

    const flights = body.flights ?? trip.flights;
    const timeError = checkWindow(flights, 3);
    if (timeError) return res.status(400).json({ success: false, message: timeError });
    if (!requestable(trip)) return res.status(409).json({ success: false, message: "Trip editing is closed." });
    const conflict = await checkConflict(userId, flights, id);
    if (conflict) return res.status(409).json({ success: false, message: conflict });

    const update = {};
    if (body.role !== undefined) update.role = body.role;
    if (body.flights !== undefined) update.flights = body.flights;
    if (body.languages !== undefined) update.languages = body.languages;
    if (body.help !== undefined) update.help = body.help;
    if (body.pickup !== undefined) update.pickup = body.pickup;
    if (body.relationship !== undefined) update.relationship = body.relationship;
    if (body.ageBand !== undefined) update.ageBand = body.ageBand;

    if (body.role === "companion") {
      update.relationship = "";
      update.ageBand = "";
    }

    const roleChanged = body.role !== undefined && body.role !== trip.role;

    const normalizeFlights = (arr) =>
      JSON.stringify(
        (arr || []).map((f) => ({
          airline: String(f.airline || "").trim().toUpperCase(),
          flightNumber: String(f.flightNumber || "").trim().toUpperCase(),
          fromCode: String(f.fromCode || "").trim().toUpperCase(),
          toCode: String(f.toCode || "").trim().toUpperCase(),
          departureTime: f.departureTime ? new Date(f.departureTime).toISOString() : "",
          arrivalTime: f.arrivalTime ? new Date(f.arrivalTime).toISOString() : "",
        }))
      );

    const flightsChanged =
      body.flights !== undefined &&
      normalizeFlights(body.flights) !== normalizeFlights(trip.flights);

    const requiresPendingInvalidation = roleChanged || flightsChanged;

    const pendingOnTrip = requiresPendingInvalidation
      ? await TravelBuddyRequest.find({ targetTripId: id, status: "PENDING" })
      : [];

    const updated = await TravelBuddy.findByIdAndUpdate(
      id,
      { $set: update },
      { new: true, runValidators: true }
    );
    if (!updated) {
      return res.status(404).json({ success: false, message: "Trip not found after update." });
    }

    if (pendingOnTrip.length) {
      await TravelBuddyRequest.updateMany(
        { targetTripId: id, status: "PENDING" },
        { $set: { status: "REJECTED", respondedAt: new Date() } }
      );

      await TravelBuddy.updateMany(
        { _id: { $in: pendingOnTrip.map((r) => r.submittedTripId) } },
        { $set: { status: "CANCELLED", matchedWith: null } }
      );

      const changeDescription = roleChanged && flightsChanged
        ? "changed the role and flight details"
        : roleChanged
          ? "changed the trip role"
          : "updated the flight details";

      await Promise.all(
        pendingOnTrip.map((reqDoc) =>
          notifyUser({
            userId: reqDoc.requesterId,
            actorId: userId,
            type: "travel_buddy_request_rejected",
            title: "Travel Buddy trip changed",
            message: `The trip owner ${changeDescription}. Your request no longer matches, so it was closed. You can send a new request against the updated trip.`,
            data: {
              requestId: String(reqDoc._id),
              targetTripId: String(id),
              submittedTripId: String(reqDoc.submittedTripId),
            },
          })
        )
      );
    }

    return res.status(200).json({
      success: true,
      message: pendingOnTrip.length
        ? `Trip updated. ${pendingOnTrip.length} pending request${pendingOnTrip.length === 1 ? "" : "s"} closed because the trip changed.`
        : "Trip updated.",
      data: updated,
    });
  } catch (error) {
    console.error("Update Trip Error:", error);
    return res.status(500).json({ success: false, message: error.message || "Unable to update trip." });
  }
};

/* ─────────────── Cancel trip (OPEN or MATCHED) ─────────────── */
export const cancelTrip = async (req, res) => {
  const userId = getUserId(req);
  const { id } = req.params;

  try {
    if (!userId || !mongoose.isValidObjectId(userId)) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid trip ID." });
    }

    const trip = await TravelBuddy.findById(id);
    if (!trip) {
      return res.status(404).json({ success: false, message: "Trip not found." });
    }
    if (String(trip.createdBy) !== String(userId)) {
      return res.status(403).json({ success: false, message: "You can only cancel your own trips." });
    }
    if (!["OPEN", "MATCHED"].includes(trip.status)) {
      return res.status(409).json({ success: false, message: "This trip can no longer be cancelled." });
    }

    if (trip.status === "OPEN") {
      const updated = await TravelBuddy.findByIdAndUpdate(
        id,
        { $set: { status: "CANCELLED", matchedWith: null } },
        { new: true }
      );

      const pendingOnTrip = await TravelBuddyRequest.find({
        targetTripId: id,
        status: "PENDING",
      });

      await TravelBuddyRequest.updateMany(
        { targetTripId: id, status: "PENDING" },
        { $set: { status: "REJECTED", respondedAt: new Date() } }
      );

      if (pendingOnTrip.length) {
        await TravelBuddy.updateMany(
          { _id: { $in: pendingOnTrip.map((r) => r.submittedTripId) } },
          { $set: { status: "CANCELLED", matchedWith: null } }
        );
      }

      await Promise.all(
        pendingOnTrip.map((reqDoc) =>
          notifyUser({
            userId: reqDoc.requesterId,
            actorId: userId,
            type: "travel_buddy_request_rejected",
            title: "Travel Buddy request cancelled",
            message: "The trip owner cancelled this trip, so your request cannot be processed.",
            data: {
              requestId: String(reqDoc._id),
              targetTripId: String(id),
              submittedTripId: String(reqDoc.submittedTripId),
            },
          })
        )
      );

      return res.status(200).json({ success: true, message: "Trip cancelled.", data: updated });
    }

    // MATCHED → reverse the match on both sides
    const acceptedRequest = await TravelBuddyRequest.findOne({
      status: "ACCEPTED",
      $or: [{ targetTripId: id }, { submittedTripId: id }],
    });

    if (!acceptedRequest) {
      const updated = await TravelBuddy.findByIdAndUpdate(
        id,
        { $set: { status: "CANCELLED", matchedWith: null } },
        { new: true }
      );
      return res.status(200).json({ success: true, message: "Trip cancelled.", data: updated });
    }

    const otherTripId =
      String(acceptedRequest.targetTripId) === String(id)
        ? acceptedRequest.submittedTripId
        : acceptedRequest.targetTripId;

    const otherPartyUserId =
      String(acceptedRequest.requesterId) === String(userId)
        ? acceptedRequest.recipientId
        : acceptedRequest.requesterId;

    await Promise.all([
      TravelBuddy.findByIdAndUpdate(id, { $set: { status: "CANCELLED", matchedWith: null } }),
      TravelBuddy.findByIdAndUpdate(otherTripId, { $set: { status: "OPEN", matchedWith: null } }),
      TravelBuddyRequest.findByIdAndUpdate(acceptedRequest._id, {
        $set: { status: "CANCELLED", respondedAt: new Date() },
      }),
    ]);

    await notifyUser({
      userId: otherPartyUserId,
      actorId: userId,
      type: "travel_buddy_match_cancelled",
      title: "Travel Buddy match cancelled",
      message: "The other member cancelled your matched Travel Buddy trip. Your trip is back in the search pool.",
      data: {
        requestId: String(acceptedRequest._id),
        cancelledTripId: String(id),
        reopenedTripId: String(otherTripId),
      },
    });

    return res.status(200).json({
      success: true,
      message: "Matched trip cancelled. The other member has been notified.",
      data: { cancelledTripId: String(id), reopenedTripId: String(otherTripId) },
    });
  } catch (error) {
    console.error("Cancel Trip Error:", error);
    return res.status(500).json({ success: false, message: error.message || "Unable to cancel trip." });
  }
};

/* ─────────────── Cancel / withdraw a request (PENDING or ACCEPTED) ─────────────── */
export const cancelTravelBuddyRequest = async (req, res) => {
  const userId = getUserId(req);
  const { id } = req.params;

  try {
    if (!userId || !mongoose.isValidObjectId(userId)) {
      return res.status(401).json({ success: false, message: "Authentication required." });
    }
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ success: false, message: "Invalid request ID." });
    }

    const request = await TravelBuddyRequest.findOne({ _id: id, requesterId: userId });
    if (!request) {
      return res.status(404).json({ success: false, message: "Request not found for this account." });
    }

    if (request.status === "PENDING") {
      await TravelBuddyRequest.findByIdAndDelete(request._id);
      await TravelBuddy.findByIdAndDelete(request.submittedTripId);

      await notifyUser({
        userId: request.recipientId,
        actorId: userId,
        type: "travel_buddy_request_withdrawn",
        title: "Travel Buddy request withdrawn",
        message: "A member withdrew their request to join your trip. Your trip remains open.",
        data: {
          targetTripId: String(request.targetTripId),
          requesterId: String(userId),
        },
      });

      return res.status(200).json({ success: true, message: "Request withdrawn." });
    }

    if (request.status === "ACCEPTED") {
      const [targetTrip, submittedTrip] = await Promise.all([
        TravelBuddy.findById(request.targetTripId),
        TravelBuddy.findById(request.submittedTripId),
      ]);

      await Promise.all([
        targetTrip
          ? TravelBuddy.findByIdAndUpdate(targetTrip._id, { $set: { status: "OPEN", matchedWith: null } })
          : Promise.resolve(),
        submittedTrip
          ? TravelBuddy.findByIdAndUpdate(submittedTrip._id, { $set: { status: "OPEN", matchedWith: null } })
          : Promise.resolve(),
        TravelBuddyRequest.findByIdAndUpdate(request._id, {
          $set: { status: "CANCELLED", respondedAt: new Date() },
        }),
      ]);

      await notifyUser({
        userId: request.recipientId,
        actorId: userId,
        type: "travel_buddy_match_cancelled",
        title: "Travel Buddy match cancelled",
        message: "The other member cancelled your matched Travel Buddy trip. Your trip is back in the search pool.",
        data: {
          requestId: String(request._id),
          targetTripId: String(request.targetTripId),
          submittedTripId: String(request.submittedTripId),
        },
      });

      return res.status(200).json({
        success: true,
        message: "Match cancelled. Your trip is back in the search pool.",
      });
    }

    return res.status(409).json({
      success: false,
      message: `This request is already ${request.status.toLowerCase()} and cannot be cancelled.`,
    });
  } catch (error) {
    console.error("Cancel Request Error:", error);
    return res.status(500).json({ success: false, message: error.message || "Unable to cancel request." });
  }
};