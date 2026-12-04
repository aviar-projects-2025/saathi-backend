import mongoose from "mongoose";
import HelpProposal from "../model/helpProposal.js";
import Ride from "../model/ride.js";
import User from "../model/user.js";
import { emitNotification } from "../../socket.js";
import { buildNotification, createNotificationService } from "../service/notification.js";
import { getProfileImageSignedUrl } from "./s3Controller.js";

const log = (...args) => console.log("[I_CAN_HELP][API]", ...args);
const warn = (...args) => console.warn("[I_CAN_HELP][API]", ...args);
const errLog = (...args) => console.error("[I_CAN_HELP][API]", ...args);

function currentUserId(req) {
  return req.user?._id || req.user?.id || req.user?.userId || req.userId || null;
}
function asId(value) {
  return value?._id || value?.id || value;
}
function sendError(res, status, message, code = "HELP_PROPOSAL_ERROR") {
  return res.status(status).json({ success: false, message, error: { code, message } });
}

/* ─── Attach signed profile URL ─── */
const signUserProfile = async (user) => {
  if (!user || typeof user !== "object") return user;
  const userData = typeof user.toObject === "function" ? user.toObject() : { ...user };
  if (!userData.profileImage) {
    return { ...userData, profileImageUrl: null };
  }
  try {
    return {
      ...userData,
      profileImageUrl: await getProfileImageSignedUrl(userData.profileImage),
    };
  } catch (error) {
    console.error("Failed to sign profile image URL:", error.message);
    return { ...userData, profileImageUrl: null };
  }
};

function publicOfferDetails(input, requestRide) {
  const source = input && typeof input === "object" ? input : {};
  const from = String(source.from ?? requestRide.from ?? "").trim();
  const destination = String(source.destination ?? requestRide.destination ?? requestRide.to ?? "").trim();
  const modeOfTravel = String(source.modeOfTravel ?? requestRide.modeOfTravel ?? "Car");
  const startTime = new Date(source.startTime ?? requestRide.startTime);
  const availableSeats = Number(source.availableSeats ?? source.totalSeats ?? requestRide.passengers ?? 1);
  const costPerSeat = source.costPerSeat === "" || source.costPerSeat === undefined
    ? null
    : source.costPerSeat === null ? null : Number(source.costPerSeat);

  if (!from || !destination) throw new Error("Origin and destination are required.");
  if (Number.isNaN(startTime.getTime())) throw new Error("A valid departure date and time are required.");
  if (!Number.isInteger(availableSeats) || availableSeats < 1 || availableSeats > 8) {
    throw new Error("Available seats must be between 1 and 8.");
  }
  if (costPerSeat !== null && (!Number.isFinite(costPerSeat) || costPerSeat < 0)) {
    throw new Error("Cost per seat must be zero or greater.");
  }

  return {
    from,
    destination,
    modeOfTravel,
    startTime,
    availableSeats,
    totalSeats: availableSeats,
    costPerSeat,
    description: String(source.description ?? "").trim(),
    notes: String(source.notes ?? "").trim(),
  };
}

export async function createHelpProposal(req, res) {
  const traceId = new mongoose.Types.ObjectId().toString();
  const helperId = currentUserId(req);
  const { requestRideId, offerDetails } = req.body || {};

  try {
    if (!helperId) return sendError(res, 401, "Authentication is required.", "UNAUTHENTICATED");
    if (!mongoose.isValidObjectId(requestRideId)) return sendError(res, 400, "Invalid request ride ID.", "INVALID_RIDE_ID");

    const requestRide = await Ride.findById(requestRideId);
    if (!requestRide) return sendError(res, 404, "Ride request not found.", "REQUEST_NOT_FOUND");
    if (String(requestRide.kind || "").toLowerCase() !== "request") {
      return sendError(res, 400, "You can offer help only for a ride request.", "NOT_A_REQUEST");
    }
    if (String(asId(requestRide.createdBy)) === String(helperId)) {
      return sendError(res, 400, "You cannot offer help on your own request.", "SELF_PROPOSAL");
    }
    if (String(requestRide.status || "OPEN").toUpperCase() !== "OPEN" || ["CANCELLED", "COMPLETED"].includes(String(requestRide.travelStatus || "").toUpperCase())) {
      return sendError(res, 409, "This ride request is no longer open.", "REQUEST_CLOSED");
    }

    const normalizedDetails = publicOfferDetails(offerDetails, requestRide);
    const existing = await HelpProposal.findOne({
      requestRideId: requestRide._id,
      helperId,
      status: "PENDING",
    });
    if (existing) return sendError(res, 409, "You already have a pending offer for this request.", "DUPLICATE_PENDING_PROPOSAL");

    const proposal = await HelpProposal.create({
      requestRideId: requestRide._id,
      requesterId: requestRide.createdBy,
      helperId,
      offerDetails: normalizedDetails,
      status: "PENDING",
    });

    try {
      const helperUser = await User.findById(helperId).select("firstName lastName");
      const notif = buildNotification({
        type: "help_proposal_received",
        actorName: helperUser?.firstName || "Someone",
      });

      const notification = await createNotificationService({
        userId: requestRide.createdBy,
        actorId: helperId,
        type: "help_proposal_received",
        category: "New Offer",
        ...notif,
        data: {
          rideId: requestRide._id,
          proposalId: proposal._id,
          helperId: helperId,
        },
      });

      emitNotification(requestRide.createdBy.toString(), {
        _id: notification._id,
        type: "help_proposal_received",
        message: notif.message,
        category: "New Offer",
        data: {
          rideId: requestRide._id,
          proposalId: proposal._id,
          helperId: helperId,
        },
      });
    } catch (notifError) {
      console.error("[I_CAN_HELP][API] Notification failed, but proposal was created:", notifError);
    }

    const result = await HelpProposal.findById(proposal._id)
      .populate("helperId", "firstName lastName profileImage zipcode")
      .populate("requestRideId")
      .lean();

    if (result && result.helperId) {
      result.helperId = await signUserProfile(result.helperId);
    }

    return res.status(201).json({ success: true, message: "Your offer to help was sent.", data: result });
  } catch (error) {
    errLog("create:failed", { traceId, message: error?.message, stack: error?.stack });
    return sendError(res, 500, error?.message || "Unable to create help proposal.", "CREATE_FAILED");
  }
}

export async function getReceivedHelpProposals(req, res) {
  const requesterId = currentUserId(req);
  try {
    if (!requesterId) return sendError(res, 401, "Authentication is required.", "UNAUTHENTICATED");
    const proposals = await HelpProposal.find({ requesterId })
      .populate("helperId", "firstName lastName profileImage zipcode")
      .populate("requestRideId")
      .sort({ createdAt: -1 })
      .lean();

    const signedProposals = await Promise.all(
      proposals.map(async (proposal) => {
        if (proposal.helperId) {
          proposal.helperId = await signUserProfile(proposal.helperId);
        }
        return proposal;
      })
    );

    return res.status(200).json({ success: true, data: signedProposals, count: signedProposals.length });
  } catch (error) {
    errLog("received:failed", { requesterId: String(requesterId || ""), message: error?.message, stack: error?.stack });
    return sendError(res, 500, "Unable to fetch help proposals.", "FETCH_FAILED");
  }
}

export async function respondToHelpProposal(req, res) {
  const requesterId = currentUserId(req);
  const { id } = req.params;
  const action = String(req.body?.action || "").toLowerCase();
  const traceId = new mongoose.Types.ObjectId().toString();

  let claimedRequestId = null;
  let originalFields = null;

  try {
    if (!requesterId) return sendError(res, 401, "Authentication is required.", "UNAUTHENTICATED");
    if (!mongoose.isValidObjectId(id)) return sendError(res, 400, "Invalid proposal ID.", "INVALID_PROPOSAL_ID");
    if (!["accept", "reject"].includes(action)) return sendError(res, 400, "Action must be accept or reject.", "INVALID_ACTION");

    const proposal = await HelpProposal.findOne({ _id: id, requesterId });
    if (!proposal) return sendError(res, 404, "Help proposal not found for this account.", "PROPOSAL_NOT_FOUND");
    if (proposal.status !== "PENDING") return sendError(res, 409, `This proposal has already been ${proposal.status.toLowerCase()}.`, "PROPOSAL_ALREADY_RESPONDED");

    if (action === "reject") {
      const updated = await HelpProposal.findOneAndUpdate(
        { _id: proposal._id, requesterId, status: "PENDING" },
        { $set: { status: "REJECTED", respondedAt: new Date() } },
        { new: true }
      );
      if (!updated) return sendError(res, 409, "This proposal was already processed.", "PROPOSAL_RACE");

      try {
        const notif = buildNotification({ type: "help_proposal_rejected" });
        const notification = await createNotificationService({
          userId: proposal.helperId,
          actorId: requesterId,
          type: "help_proposal_rejected",
          ...notif,
          data: { rideId: proposal.requestRideId, proposalId: proposal._id },
        });
        emitNotification(proposal.helperId.toString(), {
          _id: notification._id,
          type: "help_proposal_rejected",
          message: notif.message,
          data: { rideId: proposal.requestRideId, proposalId: proposal._id },
        });
      } catch (err) {
        console.error("[I_CAN_HELP][API] Reject notification failed:", err);
      }

      return res.status(200).json({ success: true, message: "Offer rejected. Your ride request remains open.", data: updated });
    }

    const requestRide = await Ride.findOne({
      _id: proposal.requestRideId,
      createdBy: requesterId,
      kind: "request",
      status: "OPEN",
      travelStatus: { $nin: ["Cancelled", "Completed"] },
    });
    if (!requestRide) return sendError(res, 409, "The original request is no longer open. Refresh My Rides.", "REQUEST_NOT_OPEN");

    const details = publicOfferDetails(proposal.offerDetails, requestRide);

    originalFields = {
      from: requestRide.from,
      destination: requestRide.destination,
      modeOfTravel: requestRide.modeOfTravel,
      startTime: requestRide.startTime,
      costPerSeat: requestRide.costPerSeat ?? null,
    };

    const matchedRide = await Ride.findOneAndUpdate(
      {
        _id: requestRide._id,
        createdBy: requesterId,
        kind: "request",
        status: "OPEN",
        travelStatus: { $nin: ["Cancelled", "Completed"] },
      },
      {
        $set: {
          status: "CLOSED",
          travelStatus: "Waiting",
          actualDriver: proposal.helperId,
          helpProposalId: proposal._id,
          from: details.from,
          destination: details.destination,
          modeOfTravel: details.modeOfTravel,
          startTime: details.startTime,
          costPerSeat: details.costPerSeat,
        },
      },
      { new: true }
    );
    if (!matchedRide) return sendError(res, 409, "Another proposal was accepted first, or this request was closed.", "REQUEST_ALREADY_CLAIMED");
    claimedRequestId = matchedRide._id;

    const accepted = await HelpProposal.findOneAndUpdate(
      { _id: proposal._id, requesterId, status: "PENDING" },
      {
        $set: {
          status: "ACCEPTED",
          confirmedRideId: matchedRide._id,
          respondedAt: new Date(),
          /* ★ Snapshot the request's original fields so un-match can restore them */
          requestSnapshot: originalFields,
        },
      },
      { new: true }
    );
    if (!accepted) throw new Error("Proposal status changed while acceptance was being processed.");

    const otherProposals = await HelpProposal.find({
      requestRideId: requestRide._id,
      _id: { $ne: proposal._id },
      status: "PENDING",
    });

    await HelpProposal.updateMany(
      { requestRideId: requestRide._id, _id: { $ne: proposal._id }, status: "PENDING" },
      { $set: { status: "REJECTED", respondedAt: new Date() } }
    );

    try {
      const acceptNotif = buildNotification({ type: "help_proposal_accepted" });
      const acceptNotification = await createNotificationService({
        userId: proposal.helperId,
        actorId: requesterId,
        type: "help_proposal_accepted",
        ...acceptNotif,
        data: { rideId: matchedRide._id, proposalId: proposal._id },
      });

      emitNotification(proposal.helperId.toString(), {
        _id: acceptNotification._id,
        type: "help_proposal_accepted",
        message: acceptNotif.message,
        data: { rideId: matchedRide._id, proposalId: proposal._id },
      });

      const rejectNotif = buildNotification({ type: "help_proposal_rejected" });
      for (const other of otherProposals) {
        const notif = await createNotificationService({
          userId: other.helperId,
          actorId: requesterId,
          type: "help_proposal_rejected",
          ...rejectNotif,
          data: { rideId: matchedRide._id, proposalId: other._id },
        });
        emitNotification(other.helperId.toString(), {
          _id: notif._id,
          type: "help_proposal_rejected",
          message: rejectNotif.message,
          data: { rideId: matchedRide._id, proposalId: other._id },
        });
      }
    } catch (err) {
      console.error("[I_CAN_HELP][API] Accept/Reject notifications failed:", err);
    }

    const ride = await Ride.findById(matchedRide._id)
      .populate("createdBy", "firstName lastName profileImage zipcode language ratingAvg ratingCount")
      .populate("actualDriver", "firstName lastName profileImage zipcode language ratingAvg ratingCount")
      .lean();

    return res.status(200).json({
      success: true,
      message: "Offer accepted. Your ride request now has a driver.",
      data: { proposal: accepted, ride },
    });
  } catch (error) {
    errLog("respond:failed", { traceId, proposalId: id, action, message: error?.message, stack: error?.stack });
    if (claimedRequestId && originalFields) {
      await Ride.findOneAndUpdate(
        { _id: claimedRequestId, kind: "request", status: "CLOSED" },
        { $set: { ...originalFields, status: "OPEN", actualDriver: null, helpProposalId: null } }
      ).catch((e) => errLog("rollback:reopenRequestFailed", e.message));
    }
    return sendError(res, 500, error?.message || "Unable to respond to help proposal.", "RESPOND_FAILED");
  }
}

/* ═════════════════════════════════════════════════════════════
   ★ UN-MATCH — either party releases the matched pair.
   The request ride goes back to OPEN with the requester's
   original fields restored. The proposal is CANCELLED.
   Other rejected proposals are NOT resurrected.
   Blocked once the ride is Started / Completed / Cancelled.
   ═════════════════════════════════════════════════════════════ */
export async function unmatchHelpProposal(req, res) {
  const userId = currentUserId(req);
  const { id } = req.params;

  try {
    if (!userId) return sendError(res, 401, "Authentication is required.", "UNAUTHENTICATED");
    if (!mongoose.isValidObjectId(id)) return sendError(res, 400, "Invalid proposal ID.", "INVALID_PROPOSAL_ID");

    const proposal = await HelpProposal.findById(id);
    if (!proposal) return sendError(res, 404, "Proposal not found.", "PROPOSAL_NOT_FOUND");
    if (proposal.status !== "ACCEPTED") {
      return sendError(res, 409, "Only an accepted match can be un-matched.", "NOT_MATCHED");
    }

    const isRequester = String(proposal.requesterId) === String(userId);
    const isHelper = String(proposal.helperId) === String(userId);
    if (!isRequester && !isHelper) {
      return sendError(res, 403, "Only the requester or the helper can un-match this ride.", "NOT_PARTY_TO_MATCH");
    }

    const ride = await Ride.findById(proposal.confirmedRideId || proposal.requestRideId);
    if (!ride) return sendError(res, 404, "Matched ride not found.", "RIDE_NOT_FOUND");

    const ts = String(ride.travelStatus || "").toUpperCase();
    if (["STARTED", "COMPLETED", "CANCELLED"].includes(ts)) {
      return sendError(res, 409, "This ride can no longer be un-matched because it has started or finished.", "RIDE_NOT_UNMATCHABLE");
    }

    const snapshot = proposal.requestSnapshot || {};
    const restore = {
      from: snapshot.from ?? ride.from,
      destination: snapshot.destination ?? ride.destination,
      modeOfTravel: snapshot.modeOfTravel ?? ride.modeOfTravel,
      startTime: snapshot.startTime ?? ride.startTime,
      costPerSeat: snapshot.costPerSeat ?? ride.costPerSeat ?? null,
      status: "OPEN",
      travelStatus: "Waiting",
      actualDriver: null,
      helpProposalId: null,
    };

    await Ride.findByIdAndUpdate(ride._id, { $set: restore }, { new: true });

    await HelpProposal.findByIdAndUpdate(
      proposal._id,
      { $set: { status: "CANCELLED", respondedAt: new Date(), confirmedRideId: null } },
      { new: true }
    );

    const otherPartyId = isRequester ? proposal.helperId : proposal.requesterId;
    try {
      const notif = buildNotification({
        type: "help_proposal_unmatched",
        actorName: isRequester ? "The rider" : "The helper",
      });
      const notification = await createNotificationService({
        userId: otherPartyId,
        actorId: userId,
        type: "help_proposal_unmatched",
        ...notif,
        data: { rideId: ride._id, proposalId: proposal._id, unmatchedBy: isRequester ? "requester" : "helper" },
      });
      emitNotification(String(otherPartyId), {
        _id: notification._id,
        type: "help_proposal_unmatched",
        message: isRequester
          ? "The rider released this match. Your accepted help is no longer active."
          : "The helper released this match. Your ride request is open again.",
        data: { rideId: ride._id, proposalId: proposal._id, unmatchedBy: isRequester ? "requester" : "helper" },
      });
    } catch (err) {
      console.error("[I_CAN_HELP][API] Un-match notification failed:", err);
    }

    return res.status(200).json({
      success: true,
      message: isRequester
        ? "You un-matched the helper. Your request is open again."
        : "You withdrew your help. The rider's request is open again.",
      data: { proposalId: proposal._id, rideId: ride._id },
    });
  } catch (error) {
    errLog("unmatch:failed", { proposalId: id, message: error?.message, stack: error?.stack });
    return sendError(res, 500, error?.message || "Unable to un-match this ride.", "UNMATCH_FAILED");
  }
}

/* ═════════════════════════════════════════════════════════════
   ★ CANCEL MATCHED RIDE — either party kills the whole trip.
   Request ride -> Cancelled, proposal -> CANCELLED.
   Blocked once the ride is Started / Completed / Cancelled.
   ═════════════════════════════════════════════════════════════ */
export async function cancelMatchedHelpRide(req, res) {
  const userId = currentUserId(req);
  const { id } = req.params;

  try {
    if (!userId) return sendError(res, 401, "Authentication is required.", "UNAUTHENTICATED");
    if (!mongoose.isValidObjectId(id)) return sendError(res, 400, "Invalid proposal ID.", "INVALID_PROPOSAL_ID");

    const proposal = await HelpProposal.findById(id);
    if (!proposal) return sendError(res, 404, "Proposal not found.", "PROPOSAL_NOT_FOUND");
    if (proposal.status !== "ACCEPTED") {
      return sendError(res, 409, "Only an accepted match can be cancelled.", "NOT_MATCHED");
    }

    const isRequester = String(proposal.requesterId) === String(userId);
    const isHelper = String(proposal.helperId) === String(userId);
    if (!isRequester && !isHelper) {
      return sendError(res, 403, "Only the requester or the helper can cancel this ride.", "NOT_PARTY_TO_MATCH");
    }

    const ride = await Ride.findById(proposal.confirmedRideId || proposal.requestRideId);
    if (!ride) return sendError(res, 404, "Matched ride not found.", "RIDE_NOT_FOUND");

    const ts = String(ride.travelStatus || "").toUpperCase();
    if (["STARTED", "COMPLETED", "CANCELLED"].includes(ts)) {
      return sendError(res, 409, "This ride can no longer be cancelled because it has started or finished.", "RIDE_NOT_CANCELLABLE");
    }

    await Ride.findByIdAndUpdate(
      ride._id,
      { $set: { status: "CANCELLED", travelStatus: "Cancelled", actualDriver: null } },
      { new: true }
    );

    await HelpProposal.findByIdAndUpdate(
      proposal._id,
      { $set: { status: "CANCELLED", respondedAt: new Date(), confirmedRideId: null } },
      { new: true }
    );

    const otherPartyId = isRequester ? proposal.helperId : proposal.requesterId;
    try {
      const notif = buildNotification({
        type: "ride_cancelled",
        actorName: isRequester ? "The rider" : "The helper",
      });
      const notification = await createNotificationService({
        userId: otherPartyId,
        actorId: userId,
        type: "ride_cancelled",
        ...notif,
        data: { rideId: ride._id, proposalId: proposal._id, cancelledBy: isRequester ? "requester" : "helper" },
      });
      emitNotification(String(otherPartyId), {
        _id: notification._id,
        type: "ride_cancelled",
        message: "Ride Cancelled.",
        data: { rideId: ride._id, proposalId: proposal._id, cancelledBy: isRequester ? "requester" : "helper" },
      });
    } catch (err) {
      console.error("[I_CAN_HELP][API] Cancel-matched notification failed:", err);
    }

    return res.status(200).json({
      success: true,
      message: "Ride Cancelled.",
      data: { proposalId: proposal._id, rideId: ride._id },
    });
  } catch (error) {
    errLog("cancel-matched:failed", { proposalId: id, message: error?.message, stack: error?.stack });
    return sendError(res, 500, error?.message || "Unable to cancel this matched ride.", "CANCEL_FAILED");
  }
}

export async function updateHelpRideStatus(req, res) {
  const helperId = currentUserId(req);
  const { rideId } = req.params;
  const nextStatus = req.body?.travelStatus;
  try {
    if (!helperId) return sendError(res, 401, "Authentication is required.", "UNAUTHENTICATED");
    if (!mongoose.isValidObjectId(rideId)) return sendError(res, 400, "Invalid ride ID.", "INVALID_RIDE_ID");
    if (!["Started", "Completed"].includes(nextStatus)) return sendError(res, 400, "travelStatus must be Started or Completed.", "INVALID_TRAVEL_STATUS");

    const ride = await Ride.findOne({ _id: rideId, actualDriver: helperId, helpProposalId: { $ne: null } });
    if (!ride) return sendError(res, 403, "Only the assigned helper can update this accepted help ride.", "NOT_ASSIGNED_HELPER");

    const allowed = nextStatus === "Started"
      ? ride.travelStatus === "Waiting"
      : ["Started", "Ongoing"].includes(ride.travelStatus);
    if (!allowed) return sendError(res, 409, `Cannot change ride from ${ride.travelStatus} to ${nextStatus}.`, "INVALID_STATUS_TRANSITION");

    const update = { travelStatus: nextStatus };
    if (nextStatus === "Started") update.startedAt = new Date();
    if (nextStatus === "Completed") update.endTime = req.body?.endTime ? new Date(req.body.endTime) : new Date();

    const updatedRide = await Ride.findOneAndUpdate(
      { _id: ride._id, actualDriver: helperId, travelStatus: ride.travelStatus },
      { $set: update },
      { new: true }
    )
      .populate("createdBy", "firstName lastName profileImage zipcode ratingAvg ratingCount")
      .populate("actualDriver", "firstName lastName profileImage zipcode ratingAvg ratingCount");
    if (!updatedRide) return sendError(res, 409, "Ride status changed concurrently. Refresh and try again.", "STATUS_RACE");

    return res.status(200).json({ success: true, message: `Ride ${nextStatus.toLowerCase()} successfully.`, data: updatedRide });
  } catch (error) {
    errLog("ride-status:failed", { rideId, message: error?.message, stack: error?.stack });
    return sendError(res, 500, "Unable to update accepted help ride status.", "RIDE_STATUS_FAILED");
  }
}

export async function getSentHelpProposals(req, res) {
  const helperId = currentUserId(req);
  try {
    if (!helperId) return sendError(res, 401, "Authentication is required.", "UNAUTHENTICATED");

    const proposals = await HelpProposal.find({ helperId })
      .populate("requestRideId")
      .populate("requesterId", "firstName lastName profileImage")
      .sort({ createdAt: -1 })
      .lean();

    const signedProposals = await Promise.all(
      proposals.map(async (proposal) => {
        if (proposal.requesterId) {
          proposal.requesterId = await signUserProfile(proposal.requesterId);
        }
        return proposal;
      })
    );

    return res.status(200).json({ success: true, data: signedProposals });
  } catch (error) {
    errLog("sent:failed", { helperId: String(helperId || ""), message: error?.message, stack: error?.stack });
    return sendError(res, 500, "Unable to fetch sent proposals.", "FETCH_FAILED");
  }
}