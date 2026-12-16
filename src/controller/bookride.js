import { safeBooking, publicLabel } from "../utils/ridePrivacy.js";
import {
  editBookRideService,
  statusBookRideService,
  deleteBookRideService,
  getBookRideService,
  getSentRequestsService,
  statusBookRide,
  findAnyUserTimeConflict,
} from "../service/bookride.js";
import { emitNotification, getIO } from "../../socket.js";

import Ride from "../model/ride.js";
import Bookride from "../model/bookride.js";
import {
  buildNotification,
  createNotificationService,
} from "../service/notification.js";

/* ═════════════════════════════════════════════════════════════
   REQUEST RIDE
   ═════════════════════════════════════════════════════════════ */
const requestRide = async (req, res) => {
  try {
    const { rideId } = req.params;
    const data = Object.fromEntries(["phone","seatsRequested","membersCount","pendingMembers","message","requestType"].filter(k=>Object.prototype.hasOwnProperty.call(req.body,k)).map(k=>[k,req.body[k]]));
    const requesterId = req.user?.userId || req.user?.id || req.user?._id;
    if (!requesterId) {
      return res.status(401).json({ success: false, message: "Unauthorized user" });
    }
    data.requestedBy = requesterId;
    data.seatsRequested = Number(data.seatsRequested ?? 1);
    if (!Number.isInteger(data.seatsRequested) || data.seatsRequested < 1 || data.seatsRequested > 7) return res.status(400).json({success:false,message:"Invalid seats"});
    data.membersCount = data.seatsRequested;
    const ride = await Ride.findById(rideId).select(
      "totalSeats createdBy modeOfTravel from destination startTime duration availableSeats status travelStatus"
    );
    if (!ride) {
      return res.status(404).json({ success: false, message: "Ride not found" });
    }
    if (!["OPEN","FULL"].includes(ride.status) || ride.travelStatus !== "Waiting") return res.status(409).json({success:false,message:"Ride is closed"});
    if (ride.createdBy.toString() === data.requestedBy.toString()) {
      return res.status(400).json({ success: false, message: "You cannot request your own ride" });
    }

    // TC-02: enforce the cancellation limit on the server.
    const cancelledRequestCount = await Bookride.countDocuments({
      rideId,
      requestedBy: requesterId,
      status: "CANCELLED",
    });
    if (cancelledRequestCount >= 3) {
      return res.status(403).json({
        success: false,
        code: "CANCELLATION_LIMIT_REACHED",
        message: "You have cancelled this ride request 3 times. You cannot request this ride again.",
        cancelledRequestCount,
        maxCancellations: 3,
      });
    }

    const rideStartMs = new Date(ride.startTime).getTime();
    if (Number.isFinite(rideStartMs) && rideStartMs - Date.now() < 60 * 60 * 1000) {
      return res.status(400).json({
        success: false,
        message: "This ride departs in less than 1 hour — requests are closed.",
      });
    }

    const conflict = await findAnyUserTimeConflict({
      userId: data.requestedBy,
      proposedStartMs: rideStartMs,
      proposedDurationMin: ride.duration || 60,
      proposedFlexMs: 0,
      excludeRideId: rideId,
    });
    if (conflict) {
      return res.status(409).json({ success: false, message: conflict });
    }

    const userRequests = await Bookride.find({
      rideId,
      requestedBy: data.requestedBy,
      status: "PENDING",
    });

    const alreadyRequestedSeats = userRequests.reduce(
      (total, req) => total + Number(req.seatsRequested || 0),
      0
    );

    const isFlight = ride.modeOfTravel === "Flight";

    if (!isFlight && userRequests?.status !== "PENDING") {
      const remainingSeats = Number(ride.availableSeats) - alreadyRequestedSeats;

      if (remainingSeats <= 0) {
        return res.status(400).json({
          success: false,
          message: "You have already requested all available seats.",
        });
      }

      if (Number(data.seatsRequested) > remainingSeats) {
        return res.status(400).json({
          success: false,
          message: `You can request only ${remainingSeats} more seat(s).`,
        });
      }
    }

    const bookingData = await Bookride.create({
      ...data,
      status:"PENDING", approvedSeats:0, rejectedSeats:0, members:[],
      rideId,
      pendingReqSeats: data.seatsRequested,
      rideOwner: ride.createdBy,
      totalSeats: ride.totalSeats,
      availableSeats: ride.availableSeats,
      requestedBy: data.requestedBy,
    });

    const populatedBooking = await Bookride.findById(bookingData._id).populate(
      "requestedBy",
      "firstName lastName profileImage email"
    );

    const actorName = populatedBooking?.requestedBy?.firstName;

    const notif = buildNotification({ type: "new_request", actorName });

    const notifictioncreated = await createNotificationService({
      userId: ride.createdBy,
      actorId: data.requestedBy,
      type: "new_request",
      ...notif,
      data: {
        rideId,
        requestId: bookingData._id,
        from: ride.from,
        destination: ride.destination,
      },
    });

    emitNotification(ride.createdBy.toString(), {
      type: "new_request",
      message: notif.message,
      category: notif.title,
      data: {
        bookingData,
        _id: notifictioncreated._id,
        rideId,
        profileImage: populatedBooking?.requestedBy?.profileImage,
        requestBy: populatedBooking,
        requestId: bookingData._id,
      },
    });

    res.status(201).json({
      success: true,
      message: isFlight ? "Companion request sent successfully" : "Seat request sent successfully",
      data: bookingData,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const getBookride = async (req, res) => {
  try {
    const { userId } = req.params;
    if (String(userId) !== req.user.userId) return res.status(403).json({success:false,message:"Forbidden"});
    const { type } = req.query;
    const rides = await getBookRideService(userId, type);
    res.status(200).json({ success: true, totalRides: rides.length, data: rides });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const getBookrideSend = async (req, res) => {
  try {
    const { userId } = req.params;
    if (String(userId) !== req.user.userId) return res.status(403).json({success:false,message:"Forbidden"});
    const requests = await getSentRequestsService(userId);
    res.status(200).json({ success: true, data: requests });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const statusBookride = async (req, res) => {
  try {
    const { requestId } = req.params;
    const { type: statusType } = req.query;

    const scope = String(req.query.scope || req.body?.scope || "all").toLowerCase();

    if (!["Approve", "Reject", "Cancel"].includes(statusType)) {
      return res.status(400).json({ success: false, message: "Invalid status type" });
    }

    if (statusType === "Reject" && !["pending", "approved", "all"].includes(scope)) {
      return res.status(400).json({
        success: false,
        message: "Invalid reject scope. Use 'pending', 'approved' or 'all'.",
      });
    }

    const notifType =
      statusType === "Approve" ? "request_accepted"
        : statusType === "Cancel" ? "request_cancelled"
          : "request_rejected";

    const bookingRequest = await Bookride.findById(requestId);
    if (!bookingRequest) return res.status(404).json({ success: false, message: "Booking request not found" });

    const ride = await Ride.findById(bookingRequest.rideId);
    if (!ride) return res.status(404).json({ success: false, message: "Ride not found" });

    const actor = req.user.userId;
    const permitted = statusType === "Cancel" ? String(bookingRequest.requestedBy) === actor : String(ride.createdBy) === actor;
    if (!permitted) return res.status(403).json({success:false,message:"Forbidden"});
    if (!["PENDING","ACCEPTED"].includes(bookingRequest.status)) return res.status(409).json({success:false,message:"Request is closed"});
    /* ★ Block ALL booking status changes once the ride is started/finished */
    if (["Started", "Ongoing", "Completed", "Cancelled", "Expired"].includes(String(ride.travelStatus || ""))) {
      return res.status(409).json({
        success: false,
        message: "This ride has already started or finished — the request can no longer be changed.",
      });
    }

    const previousStatus = bookingRequest.status;
    const currentApprovedSeats = Number(bookingRequest.approvedSeats || 0);
    const currentPendingSeats = Number(bookingRequest.pendingReqSeats || 0);
    const currentRejectedSeats = Number(bookingRequest.rejectedSeats || 0);

    if (previousStatus === "REJECTED" && statusType === "Reject") {
      return res.status(400).json({ success: false, message: "Request is already rejected" });
    }

    if (previousStatus === "CANCELLED" && statusType === "Cancel") {
      return res.status(400).json({ success: false, message: "Request is already cancelled" });
    }

    const hasPendingSeats = currentPendingSeats > 0;

    if (statusType === "Approve") {
      if (ride.availableSeats === 0) {
        const pendingRequests = await Bookride.find({
          rideId: ride._id,
          status: "PENDING",
          _id: { $ne: bookingRequest._id },
        });

        await Bookride.updateMany(
          { rideId: ride._id, status: "PENDING", _id: { $ne: bookingRequest._id } },
          { $set: { status: "REJECTED" } }
        );

        for (const pendingReq of pendingRequests) {
          const notif = buildNotification({ type: "request_rejected" });
          await createNotificationService({
            userId: pendingReq.requestedBy,
            actorId: pendingReq.rideOwner,
            type: "request_rejected",
            ...notif,
            data: { rideId: pendingReq.rideId, requestId: pendingReq._id },
          });
          emitNotification(pendingReq.requestedBy.toString(), {
            type: "request_rejected",
            message: notif.message,
            data: { rideId: pendingReq.rideId, requestId: pendingReq._id },
          });
        }
      }

      if (!hasPendingSeats) {
        return res.status(400).json({ success: false, message: "No pending seats available to approve" });
      }

      const seatsToApprove = currentPendingSeats;
      const availableSeats = Number(ride.availableSeats || 0);

      if (availableSeats < seatsToApprove) {
        return res.status(400).json({ success: false, message: "Not enough available seats" });
      }

      bookingRequest.approvedSeats = currentApprovedSeats + seatsToApprove;
      bookingRequest.pendingReqSeats = 0;
      bookingRequest.seatsRequested = Math.max(bookingRequest.approvedSeats, 1);

      const pendingMembers = bookingRequest.pendingMembers || [];
      bookingRequest.members = [...(bookingRequest.members || []), ...pendingMembers];
      bookingRequest.pendingMembers = [];
      bookingRequest.status = "ACCEPTED";

      await bookingRequest.save();

      ride.availableSeats = availableSeats - seatsToApprove;
      if (ride.status !== "CANCELLED" && ride.status !== "CLOSED") {
        ride.status = ride.availableSeats > 0 ? "OPEN" : "FULL";
      }
      await ride.save();
    }
    else if (statusType === "Reject") {
      const canRejectPending = currentPendingSeats > 0;
      const canRejectApproved = currentApprovedSeats > 0;

      let rejectPending = false;
      let rejectApproved = false;

      if (scope === "pending") rejectPending = true;
      else if (scope === "approved") rejectApproved = true;
      else {
        rejectPending = canRejectPending;
        rejectApproved = canRejectApproved;
      }

      const seatsToReject =
        (rejectPending ? currentPendingSeats : 0) +
        (rejectApproved ? currentApprovedSeats : 0);

      if (seatsToReject === 0) {
        return res.status(400).json({
          success: false,
          message:
            scope === "pending" ? `No pending seats to reject (status ${previousStatus})`
              : scope === "approved" ? `No approved seats to reject (status ${previousStatus})`
                : `Cannot reject request with status ${previousStatus}`,
        });
      }

      if (rejectPending) {
        bookingRequest.pendingReqSeats = 0;
        bookingRequest.pendingMembers = [];
      }
      if (rejectApproved) {
        bookingRequest.approvedSeats = 0;
        bookingRequest.members = [];
      }

      bookingRequest.rejectedSeats = currentRejectedSeats + seatsToReject;

      if (rejectApproved && currentApprovedSeats > 0) {
        ride.availableSeats = Number(ride.availableSeats || 0) + currentApprovedSeats;
      }
      ride.rejectedSeats = Number(ride.rejectedSeats || 0) + seatsToReject;

      const remainingPending = Number(bookingRequest.pendingReqSeats || 0);
      const remainingApproved = Number(bookingRequest.approvedSeats || 0);

      if (remainingApproved > 0) bookingRequest.status = "ACCEPTED";
      else if (remainingPending > 0) bookingRequest.status = "PENDING";
      else bookingRequest.status = "REJECTED";

      bookingRequest.seatsRequested = Math.max(remainingApproved + remainingPending, 1);

      if (ride.status !== "CANCELLED" && ride.status !== "CLOSED") {
        ride.status = ride.availableSeats > 0 ? "OPEN" : "FULL";
      }

      await bookingRequest.save();
      await ride.save();
    }
    else if (statusType === "Cancel") {
      const seatsToCancel = currentPendingSeats + currentApprovedSeats;

      if (seatsToCancel === 0) {
        return res.status(400).json({
          success: false,
          message: `Cannot cancel request with status ${previousStatus}`,
        });
      }

      bookingRequest.approvedSeats = 0;
      bookingRequest.pendingReqSeats = 0;
      bookingRequest.members = [];
      bookingRequest.pendingMembers = [];
      bookingRequest.seatsRequested = Math.max(seatsToCancel, 1);
      bookingRequest.status = "CANCELLED";

      await bookingRequest.save();

      if (currentApprovedSeats > 0) {
        ride.availableSeats = Number(ride.availableSeats || 0) + currentApprovedSeats;
      }

      if (ride.status !== "CANCELLED" && ride.status !== "CLOSED") {
        ride.status = ride.availableSeats > 0 ? "OPEN" : "FULL";
      }
      await ride.save();

      /* ★ Notify driver when a passenger cancels an ACCEPTED booking */
      if (currentApprovedSeats > 0) {
        try {
          const cancelledNotif = buildNotification({
            type: "request_cancelled",
            actorName: bookingRequest.requestedBy?.firstName,
          });
          const notification = await createNotificationService({
            userId: ride.createdBy,
            actorId: bookingRequest.requestedBy,
            type: "request_cancelled",
            ...cancelledNotif,
            data: {
              rideId: ride._id,
              requestId: bookingRequest._id,
              from: ride.fromPublic || ride.from,
              destination: ride.destinationPublic || ride.destination,
            },
          });
          emitNotification(String(ride.createdBy), {
            _id: notification._id,
            type: "request_cancelled",
            message: "A passenger cancelled their seats.",
            category: "Request Cancelled",
            data: { rideId: ride._id, requestId: bookingRequest._id },
          });
        } catch (err) {
          console.error("[STATUS_BOOKRIDE][CANCEL_NOTIFY_FAILED]", err?.message);
        }
      }
    }

    const summary = await Bookride.aggregate([
      {
        $match: {
          requestedBy: bookingRequest.requestedBy,
          rideId: bookingRequest.rideId,
        },
      },
      {
        $group: {
          _id: null,
          approvedSeats: { $sum: { $ifNull: ["$approvedSeats", 0] } },
          rejectedSeats: { $sum: { $ifNull: ["$rejectedSeats", 0] } },
          pendingSeats: { $sum: { $ifNull: ["$pendingReqSeats", 0] } },
        },
      },
    ]);

    const totalSummary = summary[0] || { approvedSeats: 0, rejectedSeats: 0, pendingSeats: 0 };
    const updatedBookingRequest = await Bookride.findById(requestId);

    try {
      const notif = buildNotification({ type: notifType });
      const notification = await createNotificationService({
        userId: bookingRequest.requestedBy,
        actorId: bookingRequest.rideOwner,
        type: notifType,
        ...notif,
        data: {
          rideId: bookingRequest.rideId,
          requestId: bookingRequest._id,
          scope: statusType === "Reject" ? scope : undefined,
        },
      });
      emitNotification(bookingRequest.requestedBy.toString(), {
        type: notifType,
        message: notif.message,
        category: notif.title,
        data: {
          _id: notification._id,
          rideId: bookingRequest.rideId,
          requestId: bookingRequest._id,
          scope: statusType === "Reject" ? scope : undefined,
        },
      });
    } catch (err) {
      console.error("[STATUS_BOOKRIDE][NOTIFY_FAILED]", err?.message);
    }

    return res.status(200).json({
      success: true,
      message:
        statusType === "Approve" ? "Request approved successfully"
          : statusType === "Reject"
            ? scope === "pending" ? "Pending seats rejected successfully"
              : scope === "approved" ? "Approved seats rejected successfully"
                : "Request rejected successfully"
            : "Request cancelled successfully",
      data: {
        request: updatedBookingRequest,
        approvedSeats: Number(totalSummary.approvedSeats || 0),
        rejectedSeats: Number(totalSummary.rejectedSeats || 0),
        pendingSeats: Number(totalSummary.pendingSeats || 0),
      },
    });
  } catch (error) {
    console.error("statusBookride error:", error);
    return res.status(500).json({
      success: false,
      message: "Failed to update booking status",
      error: error.message,
    });
  }
};

const editBookride = async (req, res) => {
  try {
    const { id } = req.params;
    const updates = Object.fromEntries(["phone","message","pendingMembers"].filter(k=>Object.prototype.hasOwnProperty.call(req.body,k)).map(k=>[k,req.body[k]]));

    const existingBooking = await Bookride.findOne({_id:id,requestedBy:req.user.userId,status:{$in:["PENDING","ACCEPTED"]}}).select("rideId requestedBy").lean();

    if (!existingBooking) return res.status(404).json({success:false,message:"Request not found"});
    if (existingBooking?.rideId) {
      const ride = await Ride.findById(existingBooking.rideId).select("startTime duration").lean();

      if (ride) {
        const conflict = await findAnyUserTimeConflict({
          userId: existingBooking.requestedBy,
          proposedStartMs: new Date(ride.startTime).getTime(),
          proposedDurationMin: ride.duration || 60,
          proposedFlexMs: 0,
          excludeRideId: ride._id,
        });
        if (conflict) {
          return res.status(409).json({ success: false, message: conflict });
        }
      }
    }

    const updatedRide = await editBookRideService(id, updates, req.user.userId);

    const notif = buildNotification({
      type: "ride_request_update",
      actorName: updatedRide?.requestedBy?.firstName,
    });

    const notifictioncreated = await createNotificationService({
      userId: updatedRide?.rideId?.createdBy?._id,
      actorId: updatedRide?.requestedBy?._id,
      type: "ride_request_update",
      ...notif,
      data: {
        rideId: updatedRide?.rideId?._id,
        requestId: updatedRide?.requestedBy?._id,
        from: updatedRide?.rideId?.from,
        destination: updatedRide?.rideId?.destination,
      },
    });

    emitNotification(updatedRide?.rideId?.createdBy?._id.toString(), {
      type: "ride_request_update",
      message: notif.message,
      category: notif.title,
      data: {
        updatedRide,
        _id: notifictioncreated._id,
        rideId: updatedRide?.rideId?._id,
        profileImage: updatedRide?.requestedBy?.profileImage,
        requestBy: updatedRide?.requestedBy,
        requestId: updatedRide?.requestedBy?._id,
      },
    });

    res.status(200).json({ success: true, data: safeBooking(updatedRide, req.user.userId) });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

const deleteBookride = async (req, res) => {
  try {
    const { requestId } = req.params;
    const ride = await deleteBookRideService(requestId, req.user.userId);
    if (!ride) return res.status(404).json({ success: false, message: "Ride request not found" });
    res.status(200).json({
      success: true,
      message: "Ride request deleted successfully",
      data: ride,
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
};

export {
  requestRide,
  getBookride,
  editBookride,
  deleteBookride,
  getBookrideSend,
  statusBookride,
};