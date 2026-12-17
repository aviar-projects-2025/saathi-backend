
import cron from "node-cron";
import Ride from "../model/ride.js";
import BookRide from "../model/bookride.js";
import User from "../model/user.js";
import { emitNotification } from "../../socket.js";
import { autoRejectPendingOnStart } from "../service/bookride.js";

let isProcessing = false;

cron.schedule("* * * * *", async () => {
  // Prevent overlapping cron executions
  // within the same server process.
  if (isProcessing) return;

  isProcessing = true;

  try {
    const now = new Date();

    // ==================================================
    // 1. AUTO COMPLETE RIDES
    // Complete 1 hour after scheduled endTime.
    // ==================================================

    const completionCutoff = new Date(
      now.getTime() - 60 * 60 * 1000
    );

    const ridesToComplete = await Ride.find({
      travelStatus: {
        $in: ["Started", "Ongoing"],
      },
      endTime: {
        $ne: null,
        $lte: completionCutoff,
      },
    }).select("_id createdBy");

    for (const ride of ridesToComplete) {
      try {
        // Atomic update prevents duplicate completion.
        const completedRide = await Ride.findOneAndUpdate(
          {
            _id: ride._id,
            travelStatus: {
              $in: ["Started", "Ongoing"],
            },
            endTime: {
              $ne: null,
              $lte: completionCutoff,
            },
          },
          {
            $set: {
              travelStatus: "Completed",
              status: "COMPLETED",
            },
          },
          { new: true }
        );

        if (!completedRide) continue;

        // Increment completed ride count.
        await User.findByIdAndUpdate(
          completedRide.createdBy,
          {
            $inc: {
              completedRideCount: 1,
            },
          }
        );

        // Reject pending requests and extra seats.
        // Notify the users who requested those seats.
        const result = await autoRejectPendingOnStart(
          completedRide._id,
          "Completed"
        );

        console.log(
          "[RIDE CRON] Automatically completed:",
          completedRide._id.toString(),
          "Rejected bookings:",
          result.modifiedCount
        );

      } catch (error) {
        console.error(
          "[RIDE CRON] Auto completion failed:",
          ride._id,
          error.message
        );
      }
    }

    // ==================================================
    // 2. FIND RIDES WHOSE START TIME HAS PASSED
    // ==================================================

    const rides = await Ride.find({
      travelStatus: "Waiting",
      startTime: {
        $lte: now,
      },
    }).select(
      "_id createdBy totalSeats from destination " +
      "startTime modeOfTravel travelStatus"
    );

    if (!rides.length) return;

    // ==================================================
    // 3. PROCESS EACH RIDE
    // ==================================================

    for (const ride of rides) {
      try {
        // ----------------------------------------------
        // 4. FIND ACCEPTED BOOKINGS
        // ----------------------------------------------

        const acceptedBookings = await BookRide.find({
          rideId: ride._id,
          status: {
            $in: ["ACCEPTED", "APPROVED"],
          },
        }).select("requestedBy");

        // ----------------------------------------------
        // 5. NOTIFY ACCEPTED PASSENGERS
        // ----------------------------------------------

        for (const booking of acceptedBookings) {
          if (!booking.requestedBy) continue;

          const userId = booking.requestedBy.toString();

          emitNotification(userId, {
            type: "ride_started",
            message: "Your ride has started 🚀",
            category: "Ride Started",

            ride: {
              _id: ride._id,
              from: ride.from,
              destination: ride.destination,
              startTime: ride.startTime,
              modeOfTravel: ride.modeOfTravel,
            },

            data: {
              rideId: ride._id,
            },
          });
        }

        // ----------------------------------------------
        // 6. NOTIFY RIDE OWNER
        // ----------------------------------------------

        if (ride.createdBy) {
          const ownerId = ride.createdBy.toString();

          emitNotification(ownerId, {
            type: "ride_started",
            message:
              "Looks like you have started your ride, confirm!",
            category: "Ride Started",

            ride: {
              _id: ride._id,
              from: ride.from,
              destination: ride.destination,
              startTime: ride.startTime,
              modeOfTravel: ride.modeOfTravel,
            },

            data: {
              rideId: ride._id,
              _id: ride._id,
            },
          });
        }

        // ----------------------------------------------
        // 7. AUTO REJECT ALL PENDING SEATS
        //
        // Handles:
        // - Normal PENDING requests
        // - ACCEPTED bookings with extra pending seats
        //
        // Saves and emits rejection notifications.
        // ----------------------------------------------

        const result = await autoRejectPendingOnStart(
          ride._id,
          "Started"
        );

        if (result.modifiedCount > 0) {
          console.log(
            "[RIDE CRON] Auto rejected:",
            result.modifiedCount,
            "Ride:",
            ride._id.toString()
          );
        }

        // Ride remains Waiting until the owner confirms.
        // Do not automatically mark it as Started.

      } catch (error) {
        console.error(
          "[RIDE CRON] Ride processing failed:",
          ride._id,
          error.message
        );
      }
    }

  } catch (error) {
    console.error(
      "[RIDE CRON] ERROR:",
      error
    );

  } finally {
    isProcessing = false;
  }
});
