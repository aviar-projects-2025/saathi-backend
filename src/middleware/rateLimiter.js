import rateLimit, {
    ipKeyGenerator,
} from "express-rate-limit";

import crypto from "crypto";

import RateLimit from "../model/rateLimit.js";

import {
    normalizePhoneNumber,
} from "../utils/phoneNumber.js";

const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;

const hashKey = (value) =>
    crypto
        .createHash("sha256")
        .update(String(value))
        .digest("hex");

const phoneKey = (phone) =>
    hashKey(phone);

const rejectRequest = (
    res,
    message,
    retryAfterSeconds
) => {
    res.set(
        "Retry-After",
        String(retryAfterSeconds)
    );

    return res.status(429).json({
        success: false,
        message,
        retryAfterSeconds,
    });
};

// Atomic MongoDB counter.
// Expired counters are reset without waiting
// for MongoDB's TTL cleanup.

const consumeLimit = async (
    key,
    maximum,
    duration
) => {
    const now = new Date();

    const expired = {
        $lte: [
            {
                $ifNull: [
                    "$expiresAt",
                    new Date(0),
                ],
            },
            now,
        ],
    };

    const record = await RateLimit.findOneAndUpdate(
        { _id: key },
        [
            {
                $set: {
                    count: {
                        $cond: [
                            expired,
                            1,
                            {
                                $add: [
                                    { $ifNull: ["$count", 0] },
                                    1,
                                ],
                            },
                        ],
                    },
                    expiresAt: {
                        $cond: [
                            expired,
                            new Date(now.getTime() + duration),
                            "$expiresAt",
                        ],
                    },
                },
            },
        ],
        {
            upsert: true,
            returnDocument: "after",
            updatePipeline: true,
        }
    );

    return {
        allowed: record.count <= maximum,

        remaining: Math.max(
            0,
            maximum - record.count
        ),

        retryAfterSeconds: Math.max(
            1,
            Math.ceil(
                (record.expiresAt.getTime() - Date.now()) / 1000
            )
        ),
    };
};

// GENERAL API LIMIT

export const apiLimiter = rateLimit({
    windowMs: MINUTE,
    limit: 100,

    standardHeaders: "draft-7",
    legacyHeaders: false,

    message: {
        success: false,
        message:
            "Too many requests. Please try again shortly.",
    },
});

// OTP SEND LIMIT

export const otpSendLimiter = async (
    req,
    res,
    next
) => {
    try {
        const phone = normalizePhoneNumber(
            req.body?.mobileNumber
        );

        if (!phone) {
            return res.status(400).json({
                success: false,
                message:
                    "Please enter a valid mobile number",
            });
        }

        req.body.mobileNumber = phone;

        const mobileKey = phoneKey(phone);

        const ip = hashKey(
            ipKeyGenerator(req.ip)
        );

        // 10 OTP send requests per IP
        // within 15 minutes.

        const ipLimit = await consumeLimit(
            `otp:send:ip:${ip}`,
            10,
            15 * MINUTE
        );

        if (!ipLimit.allowed) {
            return rejectRequest(
                res,
                "Too many OTP requests. Please try again later.",
                ipLimit.retryAfterSeconds
            );
        }

        // Check existing verification lock.

        const lock = await RateLimit.findOne({
            _id: `otp:lock:${mobileKey}`,
            expiresAt: {
                $gt: new Date(),
            },
        }).lean();

        if (lock) {
            return rejectRequest(
                res,
                "Too many incorrect OTP attempts. Please try again after the lock expires.",
                Math.max(
                    1,
                    Math.ceil(
                        (
                            new Date(lock.expiresAt).getTime() -
                            Date.now()
                        ) / 1000
                    )
                )
            );
        }

        // Minimum 60 seconds between OTP requests.

        const cooldown = await consumeLimit(
            `otp:cooldown:${mobileKey}`,
            1,
            MINUTE
        );

        if (!cooldown.allowed) {
            return rejectRequest(
                res,
                "Please wait before requesting another OTP.",
                cooldown.retryAfterSeconds
            );
        }

        // Maximum 3 sends per 15 minutes.

        const shortLimit = await consumeLimit(
            `otp:send:15m:${mobileKey}`,
            3,
            15 * MINUTE
        );

        if (!shortLimit.allowed) {
            return rejectRequest(
                res,
                "OTP request limit reached. Please try again later.",
                shortLimit.retryAfterSeconds
            );
        }

        // Maximum 10 sends per day.

        const dailyLimit = await consumeLimit(
            `otp:send:daily:${mobileKey}`,
            10,
            DAY
        );

        if (!dailyLimit.allowed) {
            return rejectRequest(
                res,
                "Daily OTP request limit reached.",
                dailyLimit.retryAfterSeconds
            );
        }

        next();
    } catch (error) {
        console.error(
            "OTP rate limiter failed:",
            error.message
        );

        // Fail closed. Never send SMS when
        // the rate limiter is unavailable.

        return res.status(503).json({
            success: false,
            message:
                "OTP service temporarily unavailable. Please try again later.",
        });
    }
};

// OTP VERIFICATION REQUEST LIMIT

export const otpVerifyLimiter = async (
    req,
    res,
    next
) => {
    try {
        const phone = normalizePhoneNumber(
            req.body?.mobileNumber
        );

        if (!phone) {
            return res.status(400).json({
                success: false,
                message: "Invalid mobile number",
            });
        }

        req.body.mobileNumber = phone;

        const mobileKey = phoneKey(phone);

        const result = await consumeLimit(
            `otp:verify:${mobileKey}`,
            3,
            10 * MINUTE
        );

        if (!result.allowed) {
            return rejectRequest(
                res,
                "Too many OTP verification requests. Please try again later.",
                result.retryAfterSeconds
            );
        }

        // Reserve the lock on the third attempt,
        // before the controller calls Twilio.

        if (result.remaining === 0) {
            await RateLimit.findOneAndUpdate(
                {
                    _id: `otp:lock:${mobileKey}`,
                },
                {
                    $set: {
                        count: 1,
                        expiresAt: new Date(
                            Date.now() + 10 * MINUTE
                        ),
                    },
                },
                {
                    upsert: true,
                }
            );
        }

        next();
    } catch (error) {
        console.error(
            "OTP verification limiter failed:",
            error.message
        );

        return res.status(503).json({
            success: false,
            message:
                "Verification temporarily unavailable.",
        });
    }
};

export const clearOtpVerificationLimits =
    async (phone) => {
        const key = phoneKey(phone);

        await RateLimit.deleteMany({
            _id: {
                $in: [
                    `otp:verify:${key}`,
                    `otp:lock:${key}`,
                ],
            },
        });
    };

// Legacy email OTP endpoint protection.

export const emailOtpLimiter = rateLimit({
    windowMs: 15 * MINUTE,
    limit: 3,
    standardHeaders: "draft-7",
    legacyHeaders: false,
    message: {
        success: false,
        message:
            "Too many OTP requests. Please try again later.",
    },
});