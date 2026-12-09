// controller/ride.js
import { broadcastNotification, emitNotification } from "../../socket.js";
import BookRide from "../model/bookride.js";
import { buildNotification, createNotificationService } from "../service/notification.js";
import {
  createRideService,
  deleteRideService,
  getAllRideService,
  getMyRideCountsService,
  getRideById,
  updateRideService,
} from "../service/ride.js";
import { findAnyUserTimeConflict } from "../service/bookride.js";
import Ride from "../model/ride.js";
import User from "../model/user.js";
import { isInUS, derivePublicLocationLabel } from "../utils/location.js";

/* ═════════════════════════════════════════════════════════════
   TC-1 helper
   ═════════════════════════════════════════════════════════════ */
const acceptedRideIdsFor = async (viewerId, rideIds) => {
  if (!viewerId || !rideIds?.length) return new Set();
  const ids = await BookRide.find({
    requestedBy: viewerId,
    status: { $in: ["ACCEPTED", "APPROVED"] },
    rideId: { $in: rideIds },
  }).distinct("rideId");
  return new Set(ids.map(String));
};

const sanitizeRideForViewer = (ride, viewerId, acceptedSet) => {
  if (!ride) return ride;

  const ownerId = String(ride.createdBy?._id || ride.createdBy || "");
  const viewerKey = String(viewerId || "");
  const isOwner = ownerId && viewerKey && ownerId === viewerKey;
  const isAccepted = acceptedSet?.has(String(ride._id));

  if (isOwner || isAccepted) return ride;

  const fromPublic = ride.fromPublic || derivePublicLocationLabel(ride.from);
  const destPublic = ride.destinationPublic || derivePublicLocationLabel(ride.destination);

  return {
    ...ride,
    from: fromPublic,
    destination: destPublic,
    fromLocation: ride.fromLocation ? { ...ride.fromLocation, address: fromPublic } : null,
    destinationLocation: ride.destinationLocation ? { ...ride.destinationLocation, address: destPublic } : null,
    exactPickup: "",
  };
};

/* ═════════════════════════════════════════════════════════════
   CREATE
   ═════════════════════════════════════════════════════════════ */
export const createRide = async (req, res) => {
  try {
    const { fromLocation, destinationLocation } = req.body;

    if (
      fromLocation?.latitude == null ||
      fromLocation?.longitude == null ||
      destinationLocation?.latitude == null ||
      destinationLocation?.longitude == null
    ) {
      return res.status(400).json({
        success: false,
        message: "Pickup and destination coordinates are required.",
      });
    }

    const [fromOk, toOk] = await Promise.all([
      isInUS(fromLocation.latitude, fromLocation.longitude),
      isInUS(destinationLocation.latitude, destinationLocation.longitude),
    ]);
    if (!fromOk || !toOk) {
      return res.status(400).json({
        success: false,
        message: "Rides must start and end within the United States.",
      });
    }

    const startMs = new Date(req.body.startTime).getTime();
    if (Number.isFinite(startMs) && startMs - Date.now() < 60 * 60 * 1000) {
      return res.status(400).json({
        success: false,
        message: "Ride start time must be at least 1 hour from now.",
      });
    }

    if (req.body.createdBy) {
      const flexMs =
        req.body.kind === "request"
          ? ({
            "± 15 min": 15 * 60 * 1000,
            "± 30 min": 30 * 60 * 1000,
            "± 1 hour": 60 * 60 * 1000,
            "± 2 hours": 120 * 60 * 1000,
          }[req.body.flexibility] ?? 0)
          : 0;

      const conflict = await findAnyUserTimeConflict({
        userId: req.body.createdBy,
        proposedStartMs: startMs,
        proposedDurationMin: req.body.duration ?? 60,
        proposedFlexMs: flexMs,
      });
      if (conflict) {
        return res.status(409).json({ success: false, message: conflict });
      }
    }

    const ride = await createRideService({
      ...req.body,
      fromPublic: req.body.fromPublic || derivePublicLocationLabel(req.body.from || ""),
      destinationPublic: req.body.destinationPublic || derivePublicLocationLabel(req.body.destination || ""),
      isUS: true,
    });

    if (ride) {
      const newRideUpdate = buildNotification({ type: "new_ride_added" });
      broadcastNotification({
        type: "new_ride_added",
        message: newRideUpdate.message,
        data: ride,
      });
    }

    return res.status(201).json({ success: true, data: ride });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
};

/* ═════════════════════════════════════════════════════════════
   READ
   ═════════════════════════════════════════════════════════════ */
export const getRides = async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User authentication information is missing",
      });
    }

    const result = await getAllRideService({
      type: req.query.type || "find",
      category: req.query.category,
      userId,
      searchFrom: req.query.searchFrom,
      searchDestination: req.query.searchDestination,
      search: req.query.search,
      transportMode: req.query.transportMode,
      gender: req.query.gender,
      fuelSharing: req.query.fuelSharing,
      language: req.query.language,
      page: req.query.page || 1,
      limit: req.query.limit || 10,
    });

    const rideIds = result.rides.map((r) => r._id);
    const acceptedSet = await acceptedRideIdsFor(userId, rideIds);
    const data = result.rides.map((r) => sanitizeRideForViewer(r, userId, acceptedSet));

    return res.status(200).json({
      success: true,
      totalRides: result?.totalRides,
      page: result.page,
      limit: result.limit,
      hasMore: result.hasMore,
      data,
    });
  } catch (error) {
    console.error("GET RIDES ERROR:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getMyRideCounts = async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: "User authentication information is missing",
      });
    }
    const counts = await getMyRideCountsService({ userId });
    return res.status(200).json({ success: true, data: counts });
  } catch (error) {
    console.error("GET MY RIDE COUNTS ERROR:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getSingleRide = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user?.userId || req.user?.id;
    const ride = await getRideById(id);
    if (!ride) return res.status(404).json({ success: false, message: "Ride not found" });
    const acceptedSet = await acceptedRideIdsFor(userId, [ride._id]);
    const safe = sanitizeRideForViewer(ride, userId, acceptedSet);
    return res.status(200).json({ success: true, data: safe });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* ═════════════════════════════════════════════════════════════
   UPDATE
   ═════════════════════════════════════════════════════════════ */
export const editRide = async (req, res) => {
  try {
    const { id } = req.params;
    const data = { ...req.body };

    if (data.fromLocation || data.destinationLocation) {
      const [fromOk, toOk] = await Promise.all([
        data.fromLocation ? isInUS(data.fromLocation.latitude, data.fromLocation.longitude) : Promise.resolve(true),
        data.destinationLocation ? isInUS(data.destinationLocation.latitude, data.destinationLocation.longitude) : Promise.resolve(true),
      ]);
      if (!fromOk || !toOk) {
        return res.status(400).json({
          success: false,
          message: "Rides must start and end within the United States.",
        });
      }
    }

    if (data.startTime || data.duration != null) {
      const existing = await Ride.findById(id)
        .select("createdBy startTime duration kind flexibility")
        .lean();

      if (existing) {
        const startMs = new Date(data.startTime || existing.startTime).getTime();
        const durationMin = data.duration ?? existing.duration ?? 60;
        const flexMs =
          (data.kind || existing.kind) === "request"
            ? ({
              "± 15 min": 15 * 60 * 1000,
              "± 30 min": 30 * 60 * 1000,
              "± 1 hour": 60 * 60 * 1000,
              "± 2 hours": 120 * 60 * 1000,
            }[data.flexibility || existing.flexibility] ?? 0)
            : 0;

        const conflict = await findAnyUserTimeConflict({
          userId: existing.createdBy,
          proposedStartMs: startMs,
          proposedDurationMin: durationMin,
          proposedFlexMs: flexMs,
          excludeRideId: id,
        });
        if (conflict) {
          return res.status(409).json({ success: false, message: conflict });
        }
      }
    }

    if (data.from) data.fromPublic = data.fromPublic || derivePublicLocationLabel(data.from);
    if (data.destination) data.destinationPublic = data.destinationPublic || derivePublicLocationLabel(data.destination);
    data.isUS = true;

    const updatedRide = await updateRideService(id, data);
    if (!updatedRide) return res.status(404).json({ success: false, message: "Ride not found" });

    const bookedRide = await BookRide.find({ status: "ACCEPTED", rideId: updatedRide._id });

    for (const booking of bookedRide) {
      emitNotification(booking.requestedBy, {
        type: "ride_status",
        message: `Your ride ${updatedRide.travelStatus} 🚀`,
        ride: {
          _id: updatedRide._id,
          from: updatedRide.fromPublic || updatedRide.from,
          destination: updatedRide.destinationPublic || updatedRide.destination,
          startTime: updatedRide.startTime,
          modeOfTravel: updatedRide.modeOfTravel,
        },
        data: { rideId: updatedRide._id, status: updatedRide.travelStatus },
      });
    }

    return res.status(200).json({ success: true, data: updatedRide });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* ═════════════════════════════════════════════════════════════
   DELETE / CANCEL / MISC
   ═════════════════════════════════════════════════════════════ */
export const deleteRide = async (req, res) => {
  try {
    const { id } = req.params;
    await deleteRideService(id);
    return res.status(200).json({ status: true, message: "Ride Deleted" });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const getUserRides = async (req, res) => {
  try {
    const { id } = req.params;
    const ride = await getRideById(id);
    return res.status(200).json({ success: true, data: ride });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

/* ═════════════════════════════════════════════════════════════
   ★ CANCEL RIDE — owner kills the whole ride.
   Blocked once travelStatus is Started/Completed/Cancelled/Expired.
   Flips every PENDING+ACCEPTED booking to CANCELLED and notifies
   each affected passenger "Ride Cancelled."
   ═════════════════════════════════════════════════════════════ */
export const cancelRide = async (req, res) => {
  try {
    const { id } = req.params;

    const ride = await Ride.findById(id);
    if (!ride) return res.status(404).json({ success: false, message: "Ride not found" });

    const ts = String(ride.travelStatus || "").toUpperCase();
    if (["STARTED", "COMPLETED", "CANCELLED", "EXPIRED"].includes(ts)) {
      return res.status(409).json({
        success: false,
        message: "This ride can no longer be cancelled because it has already started or finished.",
      });
    }

    const updatedRide = await Ride.findByIdAndUpdate(
      id,
      { travelStatus: "Cancelled", status: "CANCELLED" },
      { new: true }
    );

    const affectedBookings = await BookRide.find({
      rideId: id,
      status: { $in: ["PENDING", "ACCEPTED", "APPROVED"] },
    });

    if (affectedBookings.length > 0) {
      await BookRide.updateMany(
        { rideId: id, status: { $in: ["PENDING", "ACCEPTED", "APPROVED"] } },
        { $set: { status: "CANCELLED" } }
      );

      for (const booking of affectedBookings) {
        try {
          const notif = await createNotificationService({
            userId: booking.requestedBy,
            actorId: updatedRide.createdBy,
            type: "ride_cancelled",
            message: "Ride Cancelled.",
            category: "Ride Cancelled",
            data: {
              rideId: updatedRide._id,
              status: updatedRide.travelStatus,
              requestId: booking._id,
              from: updatedRide.fromPublic || updatedRide.from,
              destination: updatedRide.destinationPublic || updatedRide.destination,
            },
          });

          emitNotification(String(booking.requestedBy), {
            type: "ride_cancelled",
            message: "Ride Cancelled.",
            category: "Ride Cancelled",
            ride: {
              _id: updatedRide._id,
              from: updatedRide.fromPublic || updatedRide.from,
              destination: updatedRide.destinationPublic || updatedRide.destination,
              startTime: updatedRide.startTime,
              modeOfTravel: updatedRide.modeOfTravel,
            },
            data: {
              _id: notif._id,
              rideId: updatedRide._id,
              status: updatedRide.travelStatus,
            },
          });
        } catch (err) {
          console.error("[CANCEL_RIDE][NOTIFY_FAILED]", booking._id, err?.message);
        }
      }
    }

    return res.status(200).json({ success: true, message: "Ride Cancelled" });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
};

export const checkActiveRide = async (req, res) => {
  try {
    const { userId } = req.params;
    const hasActiveRide = await checkActiveRideService(userId);
    return res.status(200).json({ success: true, hasActiveRide });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};