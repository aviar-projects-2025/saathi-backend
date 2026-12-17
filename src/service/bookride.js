import { safeBooking } from "../utils/ridePrivacy.js";
import mongoose from "mongoose";
import BookRide from "../model/bookride.js";
import Ride from "../model/ride.js";
import TravelBuddy from "../model/travelBuddy.js";
import { getProfileImageSignedUrl } from "../controller/s3Controller.js";
import { emitNotification } from "../../socket.js";
import { createNotificationService } from "./notification.js";

/* ═════════════════════════════════════════════════════════════
   ★ CONFLICT HELPER — shared by controller/ride.js and
   controller/bookride.js. Prevents creating/requesting/editing
   any trip that overlaps an active (incl. Started) ride.
   ═════════════════════════════════════════════════════════════ */
export const FLEX_TO_MS = {
  "± 15 min": 15 * 60 * 1000,
  "± 30 min": 30 * 60 * 1000,
  "± 1 hour": 60 * 60 * 1000,
  "± 2 hours": 120 * 60 * 1000,
};

export const findUserTimeConflict = async ({
  userId,
  proposedStartMs,
  proposedDurationMin,
  proposedFlexMs = 0,
  excludeRideId = null,
}) => {
  if (!userId || !Number.isFinite(proposedStartMs)) return null;

  const proposedStart = proposedStartMs - proposedFlexMs;
  const proposedEnd =
    proposedStartMs + (proposedDurationMin || 60) * 60 * 1000 + proposedFlexMs;

  const bookedRideIds = await BookRide.find({
    requestedBy: userId,
    status: "ACCEPTED",
  }).distinct("rideId");

  const query = {
    $or: [
      { createdBy: userId },
      { actualDriver: userId },
      ...(bookedRideIds.length ? [{ _id: { $in: bookedRideIds } }] : []),
    ],
    travelStatus: { $nin: ["Cancelled", "Completed", "Expired"] },
    startTime: { $ne: null },
  };
  if (excludeRideId) query._id = { $ne: excludeRideId };

  const activeRides = await Ride.find(query)
    .select("from destination startTime duration kind flexibility travelStatus")
    .lean();

  for (const other of activeRides) {
    const exStart = new Date(other.startTime).getTime();
    if (!Number.isFinite(exStart)) continue;

    const exFlex =
      other.kind === "request" ? (FLEX_TO_MS[other.flexibility] ?? 0) : 0;
    const exEnd = exStart + (other.duration || 60) * 60 * 1000;

    const exStartWindow = exStart - exFlex;
    const exEndWindow = exEnd + exFlex;

    if (proposedStart < exEndWindow && proposedEnd > exStartWindow) {
      const fmt = (ts) =>
        new Date(ts).toLocaleString("en-US", {
          month: "short",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
        });
      return `This trip overlaps with your existing ${other.kind === "request" ? "ride request" : "ride"
        } from ${other.from} → ${other.destination} on ${fmt(
          exStart
        )}. Please choose a different time.`;
    }
  }
  return null;
};

/* ═════════════════════════════════════════════════════════════
   ★ COMBINED HELPER — checks rides AND Travel Buddy trips.
   Used by createRide, editRide, requestRide, editBookride.

   Travel Buddy window = first segment departure → last segment
   arrival. Only COMPANION trips (role: "companion") with
   isRequestSubmission: false and status in { OPEN, MATCHED }
   count as the user's own travel. Parent-role trips are inert
   and never block anything.
   ═════════════════════════════════════════════════════════════ */
const getTravelBuddyWindow = (trip) => {
  const flights = Array.isArray(trip?.flights) ? trip.flights : [];
  if (!flights.length) return null;

  const first = flights[0];
  const last = flights[flights.length - 1];
  const start = new Date(first?.departureTime).getTime();
  const end = new Date(last?.arrivalTime).getTime();

  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end, from: first?.fromCode || "?", to: last?.toCode || "?" };
};

const formatConflictWindow = (ts) =>
  new Date(ts).toLocaleString("en-US", {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });

export const findAnyUserTimeConflict = async ({
  userId,
  proposedStartMs,
  proposedDurationMin,
  proposedFlexMs = 0,
  excludeRideId = null,
  excludeTripId = null,
}) => {
  if (!userId || !Number.isFinite(proposedStartMs)) return null;

  /* 1) Ride-vs-ride (existing helper, unchanged) */
  const rideConflict = await findUserTimeConflict({
    userId,
    proposedStartMs,
    proposedDurationMin,
    proposedFlexMs,
    excludeRideId,
  });
  if (rideConflict) return rideConflict;

  const proposedStart = proposedStartMs - proposedFlexMs;
  const proposedEnd =
    proposedStartMs + (proposedDurationMin || 60) * 60 * 1000 + proposedFlexMs;

  /* 2) Proposed window vs user's active COMPANION Travel Buddy trips */
  const tripQuery = {
    createdBy: userId,
    role: "companion",
    status: { $in: ["OPEN", "MATCHED"] },
    isRequestSubmission: false,
  };
  if (excludeTripId) tripQuery._id = { $ne: excludeTripId };

  const activeTrips = await TravelBuddy.find(tripQuery)
    .select("flights status role")
    .lean();

  for (const trip of activeTrips) {
    const win = getTravelBuddyWindow(trip);
    if (!win) continue;
    if (proposedStart < win.end && proposedEnd > win.start) {
      return `This overlaps with your Travel Buddy trip from ${win.from} → ${win.to} on ${formatConflictWindow(win.start)}. Please choose a different time.`;
    }
  }

  return null;
};

/* ═════════════════════════════════════════════════════════════
   ★ REVERSE DIRECTION — used by Travel Buddy create/update to
   check the new trip window against the user's active rides
   and other active COMPANION Travel Buddy trips.

   NOTE: callers MUST skip this function entirely when the trip
   being written has role === "parent". Parent trips are inert
   and are never blocked by rides or other trips.
   ═════════════════════════════════════════════════════════════ */
export const findAnyUserTripConflict = async ({
  userId,
  proposedStartMs,
  proposedEndMs,
  excludeTripId = null,
}) => {
  if (!userId || !Number.isFinite(proposedStartMs) || !Number.isFinite(proposedEndMs)) {
    return null;
  }
  if (proposedEndMs <= proposedStartMs) return null;

  /* 1) Trip window vs user's active rides (incl. Started, incl. booked-as-passenger) */
  const rideConflict = await findUserTimeConflict({
    userId,
    proposedStartMs,
    proposedDurationMin: Math.max(1, Math.round((proposedEndMs - proposedStartMs) / 60000)),
    proposedFlexMs: 0,
  });
  if (rideConflict) return rideConflict;

  /* 2) Trip window vs user's other active COMPANION Travel Buddy trips */
  const tripQuery = {
    createdBy: userId,
    role: "companion",
    status: { $in: ["OPEN", "MATCHED"] },
    isRequestSubmission: false,
  };
  if (excludeTripId) tripQuery._id = { $ne: excludeTripId };

  const otherTrips = await TravelBuddy.find(tripQuery)
    .select("flights status role")
    .lean();

  for (const other of otherTrips) {
    const win = getTravelBuddyWindow(other);
    if (!win) continue;
    if (proposedStartMs < win.end && proposedEndMs > win.start) {
      return `This trip overlaps with your existing Travel Buddy trip from ${win.from} → ${win.to} on ${formatConflictWindow(win.start)}. Please choose different flights.`;
    }
  }

  return null;
};

/* ─────────────────────────────────────────────────────────────
   Signed-URL helpers
   ───────────────────────────────────────────────────────────── */
const addProfileImageUrl = async (user) => {
  if (!user || typeof user !== "object") return user;

  const userData =
    typeof user.toObject === "function" ? user.toObject() : { ...user };

  if (!("profileImage" in userData)) return userData;

  try {
    return {
      ...userData,
      profileImageUrl: userData.profileImage
        ? await getProfileImageSignedUrl(userData.profileImage)
        : null,
    };
  } catch (err) {
    console.error("[BOOKRIDE][SIGN_FAILED]", err.message);
    return { ...userData, profileImageUrl: null };
  }
};

const addBookRideImageUrls = async (booking) => {
  if (!booking) return booking;

  const data =
    typeof booking.toObject === "function" ? booking.toObject() : { ...booking };

  const requestedBy = await addProfileImageUrl(data.requestedBy);

  let rideId = data.rideId;
  if (rideId && typeof rideId === "object") {
    const rideData =
      typeof rideId.toObject === "function" ? rideId.toObject() : { ...rideId };

    const [createdBy, actualDriver] = await Promise.all([
      addProfileImageUrl(rideData.createdBy),
      addProfileImageUrl(rideData.actualDriver),
    ]);

    rideId = { ...rideData, createdBy, actualDriver };
  }

  return { ...data, requestedBy, rideId };
};

const addBookRideImageUrlsToList = async (list) =>
  Promise.all((list || []).map(addBookRideImageUrls));

/* ─────────────────────────────────────────────────────────────
   Create
   ───────────────────────────────────────────────────────────── */
const createBookRideService = async (data) => {
  return await BookRide.create(data);
};

/* ─────────────────────────────────────────────────────────────
   Sent requests
   ───────────────────────────────────────────────────────────── */
const getSentRequestsService = async (userId) => {
  const bookings = await BookRide.find({ requestedBy: userId })
    .populate({
      path: "rideId",
      populate: [
        { path: "createdBy", select: "firstName lastName profileImage ratingAvg ratingCount completedRideCount" },
        { path: "actualDriver", select: "firstName lastName profileImage zipcode language ratingAvg ratingCount completedRideCount" },
      ],
    })
    .populate("requestedBy", "firstName lastName profileImage ratingAvg ratingCount completedRideCount")
    .sort({ createdAt: -1 })
    .lean();

  return (await addBookRideImageUrlsToList(bookings)).map(b=>safeBooking(b,userId));
};

/* ─────────────────────────────────────────────────────────────
   Edit
   ───────────────────────────────────────────────────────────── */
const editBookRideService = async (requestId, updates, userId) => {
  if (!userId) throw new Error("Unauthorized");
  const existingRequest = await BookRide.findOne({_id:requestId,requestedBy:userId,status:{$in:["PENDING","ACCEPTED"]}});
  if (!existingRequest) throw new Error("Request not found");

  const ride = await Ride.findById(existingRequest.rideId);
  if (!ride) throw new Error("Ride not found");

  if (ride.travelStatus !== "Waiting") throw new Error("Ride is closed");
  const newPendingMembers = Array.isArray(updates.pendingMembers)
    ? updates.pendingMembers
    : existingRequest.pendingMembers || [];

  const approvedCount = Number(existingRequest.approvedSeats || 0);
  const pendingCount = newPendingMembers.length;
  const totalMembersCount = approvedCount + pendingCount;
  if (pendingCount > Number(ride.availableSeats || 0) || totalMembersCount < 1 || totalMembersCount > 7) throw new Error("Invalid seat count");

  const pendingReqSeats =
    existingRequest.status === "ACCEPTED" ? pendingCount : totalMembersCount;

  const finalUpdates = {
    ...Object.fromEntries(["phone", "message"].filter(k => Object.prototype.hasOwnProperty.call(updates,k)).map(k => [k,updates[k]])),
    pendingMembers: newPendingMembers,
    membersCount: totalMembersCount,
    seatsRequested: totalMembersCount,
    pendingReqSeats,
  };

  delete finalUpdates.members;

  const updatedRequest = await BookRide.findOneAndUpdate(
    {_id:requestId,requestedBy:userId,status:existingRequest.status},
    {$set:finalUpdates},
    { new: true, runValidators:true },
  )
    .populate("requestedBy", "firstName lastName profileImage ratingAvg ratingCount completedRideCount")
    .populate({
      path: "rideId",
      populate: [
        { path: "createdBy", select: "firstName lastName profileImage ratingAvg ratingCount completedRideCount" },
        { path: "actualDriver", select: "firstName lastName profileImage zipcode language ratingAvg ratingCount completedRideCount" },
      ],
    })
    .lean();

  return addBookRideImageUrls(updatedRequest);
};

/* ─────────────────────────────────────────────────────────────
   Get list
   ───────────────────────────────────────────────────────────── */
const getBookRideService = async (userId, type) => {
  if (type === "requested") {
    const bookings = await BookRide.find({ requestedBy: userId })
      .populate({
        path: "rideId",
        populate: [
          { path: "createdBy", select: "firstName lastName profileImage ratingAvg ratingCount completedRideCount" },
          { path: "actualDriver", select: "firstName lastName profileImage zipcode language ratingAvg ratingCount completedRideCount" },
        ],
      })
      .populate("requestedBy", "firstName lastName profileImage ratingAvg ratingCount completedRideCount")
      .sort({ createdAt: -1 })
      .lean();

    return (await addBookRideImageUrlsToList(bookings)).map(b=>safeBooking(b,userId));


  }



  if (type === "received") {
    const bookings = await BookRide.find({ rideOwner: userId })
      .populate({
        path: "rideId",
        populate: [
          {
            path: "createdBy",
            select: "firstName lastName profileImage ratingAvg ratingCount completedRideCount",
          },
          {
            path: "actualDriver",
            select: "firstName lastName profileImage zipcode language ratingAvg ratingCount completedRideCount",
          },
        ],
      })
      .populate({
        path: "requestedBy",
        select: "firstName lastName profileImage ratingAvg ratingCount ratingSum completedRideCount referredBy",
        populate: {
          path: "referredBy",
          select: "firstName lastName",
        },
      })
      .sort({ createdAt: -1 })
      .lean();

    return (await addBookRideImageUrlsToList(bookings)).map(b=>safeBooking(b,userId));
  }

  return [];
};

/* ─────────────────────────────────────────────────────────────
   Legacy status service
   ───────────────────────────────────────────────────────────── */
const statusBookRide = async (requestId, type) => {
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const rideRequested = await BookRide.findById(requestId).session(session);
    if (!rideRequested) throw new Error("Request not found");

    let status;
    let approvedSeats = rideRequested.approvedSeats || 0;
    let rejectedSeats = rideRequested.rejectedSeats || 0;
    let pendingReqSeats = rideRequested.pendingReqSeats || 0;
    let members = rideRequested.members || [];
    let pendingMembers = rideRequested.pendingMembers || [];
    let seatsRequested = rideRequested.seatsRequested || 0;
    let newlyApprovedSeats = 0;

    if (type === "Approve") {
      status = "ACCEPTED";
      if (pendingReqSeats > 0) {
        newlyApprovedSeats = pendingReqSeats;
        approvedSeats += pendingReqSeats;
        pendingReqSeats = 0;
        members = [...members, ...pendingMembers];
        pendingMembers = [];
      }
    } else if (type === "Reject") {
      status = approvedSeats > 0 ? "ACCEPTED" : "REJECTED";
      if (pendingReqSeats > 0) rejectedSeats += pendingReqSeats;
      pendingReqSeats = 0;
      pendingMembers = [];
      seatsRequested = 0;
    } else if (type === "Cancel") {
      status = "CANCELLED";
      pendingReqSeats = 0;
      seatsRequested = 0;
    }

    const request = await BookRide.findByIdAndUpdate(
      requestId,
      { status, approvedSeats, rejectedSeats, pendingReqSeats, members, pendingMembers },
      { new: true, session },
    );

    if (!request) throw new Error("Request not found");

    if (type === "Approve" && newlyApprovedSeats > 0) {
      const rideId = request.rideId;
      const ride = await Ride.findById(rideId).session(session);
      if (!ride) throw new Error("Ride not found");

      if (ride.availableSeats < newlyApprovedSeats) {
        throw new Error(
          `${newlyApprovedSeats} seats not available, ${ride.availableSeats} seats only left`,
        );
      }

      const updatedSeats = ride.availableSeats - newlyApprovedSeats;
      const updatedStatus = updatedSeats === 0 ? "FULL" : ride.status;

      await Ride.findByIdAndUpdate(
        rideId,
        { availableSeats: updatedSeats, status: updatedStatus },
        { new: true, session },
      );
    }

    await session.commitTransaction();
    session.endSession();
    return request;
  } catch (err) {
    await session.abortTransaction();
    session.endSession();
    throw err;
  }
};

const statusBookRideService = async (requestId, statusType) => {
  const bookingRequest = await BookRide.findById(requestId);
  if (!bookingRequest) throw new Error("Request not found");

  if (statusType === "Approve") bookingRequest.status = "ACCEPTED";
  else if (statusType === "Reject") bookingRequest.status = "REJECTED";
  else if (statusType === "Cancel") bookingRequest.status = "CANCELLED";

  await bookingRequest.save();
  return bookingRequest;
};

const getBookRideById = async (id) => {
  return await BookRide.findById(id);
};

const deleteBookRideService = async (id, userId) => {
  if (!userId) throw new Error("Unauthorized");
  // Preserve cancellation history and prevent deleting approved seats.
  return await BookRide.findOneAndUpdate({_id:id,requestedBy:userId,status:"PENDING",approvedSeats:0},{$set:{status:"CANCELLED",pendingReqSeats:0,pendingMembers:[]}},{new:true});
};

/* ─────────────────────────────────────────────────────────────
   Auto-reject pending seats when a ride starts
   ───────────────────────────────────────────────────────────── */
const autoRejectPendingOnStart = async (
  rideId,
  travelStatus = "Started"
) => {
  if (!rideId) {
    return { affected: [], modifiedCount: 0 };
  }

  const ride = await Ride.findById(rideId)
    .select("_id createdBy")
    .lean();

  if (!ride) {
    return { affected: [], modifiedCount: 0 };
  }

  const pendingBookings = await BookRide.find({
    rideId,
    pendingReqSeats: { $gt: 0 },
    status: {
      $in: ["PENDING", "ACCEPTED", "APPROVED"],
    },
  }).lean();

  const affected = [];
  let modifiedCount = 0;

  for (const booking of pendingBookings) {
    try {
      // Atomically reject only the pending seats.
      // Return the booking before the update.
      const previousBooking = await BookRide.findOneAndUpdate(
        {
          _id: booking._id,
          pendingReqSeats: { $gt: 0 },
          status: {
            $in: ["PENDING", "ACCEPTED", "APPROVED"],
          },
        },
        [
          {
            $set: {
              rejectedSeats: {
                $add: [
                  { $ifNull: ["$rejectedSeats", 0] },
                  "$pendingReqSeats",
                ],
              },

              pendingReqSeats: 0,
              pendingMembers: [],

              status: {
                $cond: [
                  {
                    $gt: [
                      { $ifNull: ["$approvedSeats", 0] },
                      0,
                    ],
                  },
                  "ACCEPTED",
                  "REJECTED",
                ],
              },
            },
          },
        ],
        {
          new: false,
          updatePipeline: true,
        }
      ).lean();

      // Already processed by another execution.
      if (!previousBooking) continue;

      affected.push(previousBooking);
      modifiedCount++;

      if (!previousBooking.requestedBy) continue;

      const userId = previousBooking.requestedBy;
      const rejectedSeats = previousBooking.pendingReqSeats;
      const approvedSeats = previousBooking.approvedSeats || 0;

      const isExtraSeatRequest = approvedSeats > 0;

      const reason =
        travelStatus === "Completed"
          ? "the ride has already been completed"
          : "the ride has already started";

      const message = isExtraSeatRequest
        ? `Your extra seat request (${rejectedSeats} seat(s)) was automatically rejected because ${reason}.`
        : `Your ride request was automatically rejected because ${reason}.`;

      // Save notification in database.
      const notification = await createNotificationService({
        userId,
        actorId: ride.createdBy,
        type: "request_rejected",
        category: "Request Rejected",
        message,
        data: {
          rideId: ride._id,
          requestId: previousBooking._id,
          rejectedSeats,
          approvedSeats,
          autoRejected: true,
          isExtraSeatRequest,
        },
      });

      // Send real-time notification to requested user.
      emitNotification(userId.toString(), {
        _id: notification?._id,
        type: "request_rejected",
        category: "Request Rejected",
        message,
        data: {
          _id: notification?._id,
          rideId: ride._id,
          requestId: previousBooking._id,
          rejectedSeats,
          approvedSeats,
          autoRejected: true,
          isExtraSeatRequest,
        },
      });

      console.log(
        "[AUTO_REJECT] Notification sent to:",
        userId.toString()
      );

    } catch (error) {
      console.error(
        "[AUTO_REJECT][FAILED]",
        booking._id,
        error.message
      );
    }
  }

  return {
    affected,
    modifiedCount,
  };
};

export {
  createBookRideService,
  editBookRideService,
  getBookRideService,
  getBookRideById,
  statusBookRideService,
  getSentRequestsService,
  deleteBookRideService,
  statusBookRide,
  addBookRideImageUrls,
  autoRejectPendingOnStart,
};