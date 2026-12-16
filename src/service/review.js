import Review from "../model/review.js";
import Ride from "../model/ride.js";
import User from "../model/user.js";
import BookRide from "../model/bookride.js";
import mongoose from "mongoose";

import {
    getProfileImageSignedUrl,
} from "../controller/s3Controller.js";

// ======================================================
// CONSTANTS
// ======================================================

const ACCEPTED_STATUSES = ["ACCEPTED"];

const PUBLIC_USER_FIELDS = [
    "firstName",
    "lastName",
    "profileImage",
    "completedRideCount",
    "ratingAvg",
    "ratingCount",
].join(" ");

// ======================================================
// ERROR HELPER
// ======================================================

const createError = (message, statusCode = 400) => {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
};

// ======================================================
// ID HELPER
// ======================================================

const getId = (value) => {
    if (!value) return "";

    return String(value._id || value);
};

// ======================================================
// VALIDATE RATING
// ======================================================

const validateRating = (rating) => {
    if (
        typeof rating !== "number" &&
        typeof rating !== "string"
    ) {
        throw createError("Invalid rating");
    }

    const value = Number(rating);

    if (
        !Number.isInteger(value) ||
        value < 1 ||
        value > 5
    ) {
        throw createError(
            "Rating must be an integer between 1 and 5"
        );
    }

    return value;
};

// ======================================================
// VALIDATE REVIEW CONTENT
// ======================================================

const validateReviewContent = ({
    tags,
    comment,
}) => {
    if (
        tags !== undefined &&
        (
            !Array.isArray(tags) ||
            tags.some((tag) => typeof tag !== "string")
        )
    ) {
        throw createError("Invalid review tags");
    }

    if (
        comment !== undefined &&
        typeof comment !== "string"
    ) {
        throw createError("Invalid review comment");
    }

    return {
        tags: tags || [],
        comment: comment?.trim() || "",
    };
};

// ======================================================
// COMPLETED RIDE CHECK
// ======================================================

const isCompletedRide = (ride) => {
    return (
        String(ride?.travelStatus).toUpperCase() ===
        "COMPLETED"
    );
};

// ======================================================
// GET RIDE PARTICIPANTS
// ======================================================

const getRideParticipants = async (
    ride,
    session = null
) => {
    // Request-type rides must have an assigned driver.
    const driverId = getId(
        ride.actualDriver ||
        (ride.kind !== "request" ? ride.createdBy : null)
    );

    if (!driverId) {
        return {
            driverId: "",
            passengerIds: new Set(),
        };
    }

    const bookings = await BookRide.find({
        rideId: ride._id,
        status: { $in: ACCEPTED_STATUSES },
        approvedSeats: { $gt: 0 },
    })
        .select("requestedBy")
        .session(session)
        .lean();

    const passengerIds = new Set(
        bookings
            .map((booking) =>
                getId(booking.requestedBy)
            )
            .filter(Boolean)
    );

    // For request-type rides, the ride creator is
    // treated as the passenger once a driver is assigned.
    if (
        ride.kind === "request" &&
        ride.actualDriver &&
        ride.createdBy
    ) {
        passengerIds.add(getId(ride.createdBy));
    }

    passengerIds.delete(driverId);

    return {
        driverId,
        passengerIds,
    };
};

// ======================================================
// VALIDATE REVIEW PARTICIPANTS
// ======================================================

const validateReviewParticipants = async ({
    ride,
    reviewerId,
    revieweeId,
    session = null,
}) => {
    const {
        driverId,
        passengerIds,
    } = await getRideParticipants(ride, session);

    const reviewer = getId(reviewerId);
    const reviewee = getId(revieweeId);

    if (!reviewer || !reviewee) {
        throw createError("Invalid review participants");
    }

    if (reviewer === reviewee) {
        throw createError(
            "You cannot review yourself"
        );
    }

    const driverReviewingPassenger =
        reviewer === driverId &&
        passengerIds.has(reviewee);

    const passengerReviewingDriver =
        passengerIds.has(reviewer) &&
        reviewee === driverId;

    if (
        !driverReviewingPassenger &&
        !passengerReviewingDriver
    ) {
        throw createError(
            "You can only review a member you travelled with",
            403
        );
    }
};

// ======================================================
// RECOMPUTE USER RATING AGGREGATES
// ======================================================

export const recomputeUserRating = async (
    userId,
    session = null
) => {
    if (!mongoose.isValidObjectId(userId)) {
        throw createError("Invalid user ID");
    }

    const objectId =
        new mongoose.Types.ObjectId(String(userId));

    const aggregation = Review.aggregate([
        {
            $match: {
                revieweeId: objectId,
            },
        },
        {
            $group: {
                _id: "$revieweeId",
                count: { $sum: 1 },
                sum: { $sum: "$rating" },
                avg: { $avg: "$rating" },
            },
        },
    ]);

    if (session) {
        aggregation.session(session);
    }

    const [result] = await aggregation;

    const ratingCount = result?.count || 0;
    const ratingSum = result?.sum || 0;

    const ratingAvg =
        ratingCount > 0
            ? Number(
                (ratingSum / ratingCount).toFixed(2)
            )
            : 0;

    await User.updateOne(
        { _id: objectId },
        {
            $set: {
                ratingCount,
                ratingSum,
                ratingAvg,
            },
        },
        { session }
    );

    return {
        ratingCount,
        ratingSum,
        ratingAvg,
    };
};

// ======================================================
// TRANSACTION HELPER
// ======================================================

const runTransaction = async (operation) => {
    const session = await mongoose.startSession();

    try {
        let result;

        await session.withTransaction(async () => {
            result = await operation(session);
        });

        return result;
    } finally {
        await session.endSession();
    }
};

// ======================================================
// PROFILE IMAGE SIGNED URL
// ======================================================

const addProfileImageUrl = async (user) => {
    if (!user || typeof user !== "object") {
        return user;
    }

    const userData =
        typeof user.toObject === "function"
            ? user.toObject()
            : { ...user };

    if (!userData.profileImage) {
        return {
            ...userData,
            profileImageUrl: null,
        };
    }

    try {
        const profileImageUrl =
            await getProfileImageSignedUrl(
                userData.profileImage
            );

        return {
            ...userData,
            profileImageUrl,
        };
    } catch (error) {
        console.error(
            "Profile image signing failed:",
            error.message
        );

        return {
            ...userData,
            profileImageUrl: null,
        };
    }
};

// ======================================================
// GET SINGLE REVIEW WITH USER DETAILS
// ======================================================

const getReviewWithDetails = async (reviewId) => {
    const review = await Review.findById(reviewId)
        .populate(
            "reviewerId",
            PUBLIC_USER_FIELDS
        )
        .lean();

    if (!review) return null;

    return {
        ...review,
        reviewerId: await addProfileImageUrl(
            review.reviewerId
        ),
    };
};

// ======================================================
// CREATE REVIEW INTERNAL
// ======================================================

const createReviewInternal = async ({
    rideId,
    reviewerId,
    revieweeId,
    rating,
    tags = [],
    comment = "",
    autoRated = false,
}) => {
    const validRating = validateRating(rating);

    const content = validateReviewContent({
        tags,
        comment,
    });

    if (
        !mongoose.isValidObjectId(rideId) ||
        !mongoose.isValidObjectId(reviewerId) ||
        !mongoose.isValidObjectId(revieweeId)
    ) {
        throw createError("Invalid ride or user ID");
    }

    try {
        return await runTransaction(async (session) => {
            const ride = await Ride.findById(rideId)
                .session(session);

            if (!ride) {
                throw createError(
                    "Ride not found",
                    404
                );
            }

            if (!isCompletedRide(ride)) {
                throw createError(
                    "You can only review a completed ride"
                );
            }

            await validateReviewParticipants({
                ride,
                reviewerId,
                revieweeId,
                session,
            });

            const reviewee = await User.findById(
                revieweeId
            )
                .select("_id")
                .session(session);

            if (!reviewee) {
                throw createError(
                    "Review recipient not found",
                    404
                );
            }

            const existing = await Review.findOne({
                rideId,
                reviewerId,
                revieweeId,
            }).session(session);

            if (existing) {
                if (autoRated) {
                    return {
                        review: existing,
                        created: false,
                    };
                }

                throw createError(
                    "You have already reviewed this user for this ride",
                    409
                );
            }

            const [review] = await Review.create(
                [
                    {
                        rideId,
                        reviewerId,
                        revieweeId,
                        rating: validRating,
                        tags: content.tags,
                        comment: content.comment,
                        autoRated,
                        ratedBy: autoRated
                            ? "system"
                            : "user",
                    },
                ],
                { session }
            );

            await recomputeUserRating(
                revieweeId,
                session
            );

            await BookRide.updateMany(
                {
                    rideId,
                    requestedBy: reviewerId,
                    status: {
                        $in: ACCEPTED_STATUSES,
                    },
                    approvedSeats: { $gt: 0 },
                },
                {
                    $set: {
                        hasRated: true,
                    },
                },
                { session }
            );

            return {
                review,
                created: true,
            };
        });
    } catch (error) {
        if (error?.code === 11000) {
            if (autoRated) {
                const existing = await Review.findOne({
                    rideId,
                    reviewerId,
                    revieweeId,
                }).lean();

                if (existing) {
                    return {
                        review: existing,
                        created: false,
                    };
                }
            }

            throw createError(
                "You have already reviewed this user for this ride",
                409
            );
        }

        throw error;
    }
};

// ======================================================
// CREATE USER REVIEW
// ======================================================

export const createReviewService = async (data) => {
    const result = await createReviewInternal({
        rideId: data.rideId,
        reviewerId: data.reviewerId,
        revieweeId: data.revieweeId,
        rating: data.rating,
        tags: data.tags,
        comment: data.comment,
        autoRated: false,
    });

    const review = await getReviewWithDetails(
        result.review._id
    );

    return {
        review: review || result.review,
        created: result.created,
    };
};

// ======================================================
// CREATE SYSTEM REVIEW
// ======================================================

export const createSystemReviewService = async ({
    rideId,
    reviewerId,
    revieweeId,
    rating = 5,
}) => {
    return createReviewInternal({
        rideId,
        reviewerId,
        revieweeId,
        rating,
        tags: [],
        comment: "",
        autoRated: true,
    });
};

// ======================================================
// UPDATE REVIEW
// ======================================================

export const updateReviewService = async ({
    reviewId,
    reviewerId,
    rating,
    tags,
    comment,
}) => {
    const updates = {};

    if (rating !== undefined) {
        updates.rating = validateRating(rating);
    }

    const content = validateReviewContent({
        tags,
        comment,
    });

    if (tags !== undefined) {
        updates.tags = content.tags;
    }

    if (comment !== undefined) {
        updates.comment = content.comment;
    }

    if (!Object.keys(updates).length) {
        throw createError(
            "No review fields provided"
        );
    }

    return runTransaction(async (session) => {
        const review = await Review.findOneAndUpdate(
            {
                _id: reviewId,
                reviewerId,
                autoRated: { $ne: true },
            },
            {
                $set: updates,
            },
            {
                new: true,
                runValidators: true,
                session,
            }
        );

        if (!review) {
            throw createError(
                "Review not found or cannot be edited",
                404
            );
        }

        await recomputeUserRating(
            review.revieweeId,
            session
        );

        return review;
    });
};

// ======================================================
// DELETE REVIEW
// ======================================================

export const deleteReviewService = async ({
    reviewId,
    reviewerId,
}) => {
    return runTransaction(async (session) => {
        const review = await Review.findOneAndDelete(
            {
                _id: reviewId,
                reviewerId,
                autoRated: { $ne: true },
            },
            { session }
        );

        if (!review) {
            throw createError(
                "Review not found or cannot be deleted",
                404
            );
        }

        await recomputeUserRating(
            review.revieweeId,
            session
        );

        const remainingReview = await Review.exists({
            rideId: review.rideId,
            reviewerId,
        }).session(session);

        await BookRide.updateMany(
            {
                rideId: review.rideId,
                requestedBy: reviewerId,
            },
            {
                $set: {
                    hasRated: Boolean(remainingReview),
                },
            },
            { session }
        );

        return review;
    });
};

// ======================================================
// GET USER REVIEWS
// ======================================================

export const getUserReviewsService = async (userId) => {
    if (!mongoose.isValidObjectId(userId)) {
        throw createError("Invalid user ID");
    }

    const reviews = await Review.find({
        revieweeId: userId,
    })
        .populate(
            "reviewerId",
            PUBLIC_USER_FIELDS
        )
        .sort({ createdAt: -1 })
        .lean();

    return Promise.all(
        reviews.map(async (review) => ({
            ...review,
            reviewerId: await addProfileImageUrl(
                review.reviewerId
            ),
        }))
    );
};

// ======================================================
// GET PENDING REVIEWS
// ======================================================

export const getPendingReviewsService = async (
    userId
) => {
    if (!mongoose.isValidObjectId(userId)) {
        throw createError("Invalid user ID");
    }

    const currentUserId = String(userId);

    // Find rides where this user was an approved passenger.
    const acceptedBookings = await BookRide.find({
        requestedBy: userId,
        status: { $in: ACCEPTED_STATUSES },
        approvedSeats: { $gt: 0 },
    })
        .select("rideId")
        .lean();

    const bookedRideIds = acceptedBookings.map(
        (booking) => booking.rideId
    );

    // Find completed rides involving this user.
    const rides = await Ride.find({
        travelStatus: "Completed",
        $or: [
            { createdBy: userId },
            { actualDriver: userId },
            { _id: { $in: bookedRideIds } },
        ],
    })
        .sort({ startTime: -1 })
        .lean();

    if (!rides.length) {
        return [];
    }

    const rideIds = rides.map((ride) => ride._id);

    // Get all reviews already submitted by this user.
    const existingReviews = await Review.find({
        reviewerId: userId,
        rideId: { $in: rideIds },
    })
        .select("rideId revieweeId")
        .lean();

    const reviewedPairs = new Set(
        existingReviews.map(
            (review) =>
                `${getId(review.rideId)}:${getId(
                    review.revieweeId
                )}`
        )
    );

    const pendingPairs = [];

    for (const ride of rides) {
        const {
            driverId,
            passengerIds,
        } = await getRideParticipants(ride);

        if (!driverId) continue;

        let targetIds = [];

        // Driver reviews approved passengers.
        if (driverId === currentUserId) {
            targetIds = [...passengerIds];
        }

        // Passenger reviews driver.
        else if (passengerIds.has(currentUserId)) {
            targetIds = [driverId];
        }

        for (const targetId of targetIds) {
            if (targetId === currentUserId) {
                continue;
            }

            const pairKey =
                `${getId(ride._id)}:${targetId}`;

            if (reviewedPairs.has(pairKey)) {
                continue;
            }

            // Only expose the fields needed for rating.
            // Do not return private pickup information.
            pendingPairs.push({
                ride: {
                    _id: ride._id,
                    kind: ride.kind,
                    from: ride.fromPublic || "",
                    destination:
                        ride.destinationPublic || "",
                    startTime: ride.startTime,
                    endTime: ride.endTime,
                    travelStatus: ride.travelStatus,
                    modeOfTravel: ride.modeOfTravel,
                },
                targetId,
            });
        }
    }

    if (!pendingPairs.length) {
        return [];
    }

    const targetIds = [
        ...new Set(
            pendingPairs.map((item) => item.targetId)
        ),
    ];

    const users = await User.find({
        _id: { $in: targetIds },
    })
        .select(PUBLIC_USER_FIELDS)
        .lean();

    const signedUsers = await Promise.all(
        users.map(addProfileImageUrl)
    );

    const userMap = new Map(
        signedUsers.map((user) => [
            getId(user._id),
            user,
        ])
    );

    return pendingPairs
        .filter((item) =>
            userMap.has(item.targetId)
        )
        .map((item) => ({
            ride: item.ride,
            targetUser: userMap.get(item.targetId),
        }));
};