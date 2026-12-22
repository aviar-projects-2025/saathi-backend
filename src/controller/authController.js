import User from '../model/user.js';
import OTP from '../model/OTP.js';
import {
    sendOTPEmail,
    sendWelcomeEmail,
    sendPasswordResetConfirmation
} from '../service/emailService.js';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import crypto from 'crypto';
import twilioClient from '../../config/twilio.js';
import Referral from '../model/referral.js';
import ReferralInvitation from '../model/ReferralInvitation.js';
import {
    createRegistrationSession,
} from "../../config/registrationSession.js";
import registrationSession from '../model/registrationSession.js';


const generateOTP = () => {
    return Math.floor(100000 + Math.random() * 900000).toString();
};

const generateToken = () => {
    return crypto.randomBytes(32).toString('hex');
};

const generateReferralCode = () => {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
    let result = '';
    for (let i = 0; i < 8; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
};

const normalizeMobileNumber = (mobileNumber) => {
    if (!mobileNumber) {
        return null;
    }

    let phone = mobileNumber.toString().trim();

    // Remove spaces, brackets, hyphens
    phone = phone.replace(/[\s()-]/g, "");

    // Already E.164
    if (phone.startsWith("+")) {
        return phone;
    }

    // 10-digit Indian number
    if (phone.length === 10 && phone.startsWith("9")) {
        return `+91${phone}`;
    }

    // 10-digit US number
    if (phone.length === 10) {
        return `+1${phone}`;
    }

    // 91XXXXXXXXXX
    if (phone.length === 12 && phone.startsWith("91")) {
        return `+${phone}`;
    }

    // 1XXXXXXXXXX
    if (phone.length === 11 && phone.startsWith("1")) {
        return `+${phone}`;
    }

    return null;
};

const createJWT = (userId, email) => {
    return jwt.sign(
        { userId, email },
        process.env.JWT_SECRET,
        { expiresIn: '7d' }
    );
};

const register = async (req, res) => {
    try {
        const {
            firstName,
            lastName,
            password,
            gender,
            mobile,
            bio,
            city,
            language,
            dob,
        } = req.body;

        // 1. Validate required fields
        if (!firstName || !lastName || !password || !mobile) {
            return res.status(400).json({
                success: false,
                message: "Required registration fields are missing",
            });
        }

        // 2. Ensure mobile number is not already registered
        const existingUser = await User.findOne({ mobile });
        if (existingUser) {
            return res.status(400).json({
                success: false,
                message: "User already exists with this mobile number",
            });
        }

        // 3. Find the verified Referral document
        // Because sendOtp and verifyOtp already did the heavy lifting, 
        // we just need to check if this number has a verified referral.
        const referral = await Referral.findOne({ mobile: mobile });

        if (!referral) {
            return res.status(400).json({
                success: false,
                message: "No referral record found for this number.",
            });
        }

        if (referral.status !== "Verified") {
            return res.status(400).json({
                success: false,
                message: "Please verify your mobile number first.",
            });
        }

        // 4. Check if referrer still exists
        const referrer = await User.findById(referral.referredBy);
        if (!referrer) {
            return res.status(400).json({
                success: false,
                message: "The person who sent this invitation could not be found",
            });
        }

        // 5. Generate the new user's referral code
        const referralCode = generateReferralCode();

        // 6. Create the user
        const user = new User({
            firstName,
            lastName,
            password, // Make sure this is hashed before saving! (Assuming your User model does it)
            gender,
            mobile,
            bio,
            dob,
            city,
            language,
            referralCode,
            referredBy: referrer._id,
            refApprove: "Waiting", // Still needs approval from the referrer
        });

        await user.save();

        // Note: We do NOT consume the Referral here.
        // It stays as "Verified" so that this user can log in later using sendLoginOtp.

        return res.status(201).json({
            success: true,
            message: "Registration successful. Your account is waiting for approval.",
            user: {
                id: user._id,
                firstName: user.firstName,
                lastName: user.lastName,
                referralCode: user.referralCode,
                role: user.role,
                refApprove: user.refApprove,
            },
        });

    } catch (error) {
        console.error("Registration error:", error);
        return res.status(500).json({
            success: false,
            message: "Registration failed. Please try again.",
        });
    }
};

const sendOtp = async (req, res) => {
    try {
        const { mobileNumber, invitationToken } = req.body;

        if (!mobileNumber) {
            return res.status(400).json({ success: false, message: "Mobile number is required" });
        }

        const phoneNumber = normalizeMobileNumber(mobileNumber);
        if (!phoneNumber) {
            return res.status(400).json({ success: false, message: "Invalid mobile number" });
        }

        /* ── 1. Check if this user is already registered ── */
        const existingUser = await User.findOne({ mobile: phoneNumber });
        if (existingUser) {
            return res.status(400).json({
                success: false,
                status: "ALREADY_REGISTERED",
                message: "An account already exists with this mobile number. Please log in.",
            });
        }

        /* ── 2. Check the Invitation Token (for Copied Links & SMS) ── */
        let isTokenValid = false;
        let referrerId = null;
        let channel = "SMS";

        if (invitationToken) {
            // A. Try permanent User token (Copied Link)
            const userByToken = await User.findOne({ inviteToken: invitationToken });
            if (userByToken) {
                isTokenValid = true;
                referrerId = userByToken._id;
                channel = "LINK";
            } else {
                // B. Try SMS token (Legacy)
                const tokenHash = crypto.createHash("sha256").update(invitationToken).digest("hex");
                const smsInvite = await ReferralInvitation.findOne({
                    tokenHash,
                    status: "PENDING",
                    expiresAt: { $gt: new Date() },
                });
                if (smsInvite) {
                    isTokenValid = true;
                    referrerId = smsInvite.referrerId;
                    channel = "SMS";
                }
            }
        }

        /* ── 3. Fallback: Check Referral collection directly ── */
        if (!isTokenValid) {
            const referral = await Referral.findOne({ mobile: phoneNumber });
            if (!referral) {
                return res.status(404).json({
                    success: false,
                    status: "NOT_FOUND",
                    message: "No valid invitation found. Please use your invite link.",
                });
            }
            // If they are already verified in the Referral table, just let them login
            if (referral.status === "Verified") {
                return res.status(200).json({
                    success: true,
                    status: "VERIFIED",
                    message: "Your mobile number is already verified. Please log in.",
                });
            }
        }

        /* ── 4. CREATE REFERRAL DOCUMENT (If coming from a valid link) ── */
        if (isTokenValid && referrerId) {
            const existingReferral = await Referral.findOne({ mobile: phoneNumber });

            if (!existingReferral) {
                // Create a new referral record for this phone number
                await Referral.create({
                    referredBy: referrerId,
                    mobile: phoneNumber,
                    status: "Waiting", // Will become "Verified" upon OTP success
                });
            } else if (existingReferral.referredBy.toString() !== referrerId.toString()) {
                // Edge case: Someone else referred them first.
                // You can choose to overwrite, or block. Let's overwrite for now.
                existingReferral.referredBy = referrerId;
                existingReferral.status = "Waiting";
                await existingReferral.save();
            }
        }

        /* ── 5. Send OTP ── */
        const isDevelopment = process.env.NODE_ENV === "development";
        const isProduction = process.env.NODE_ENV === "production";

        if (isDevelopment) {
            return res.status(200).json({
                success: true,
                status: "OTP_SENT",
                message: "OTP sent successfully (Dev mode: use 123456)",
                development: true,
            });
        }

        if (isProduction) {
            const verification = await twilioClient.verify.v2
                .services(process.env.TWILIO_VERIFY_SID)
                .verifications.create({
                    to: phoneNumber,
                    channel: "sms",
                });

            return res.status(200).json({
                success: true,
                status: "OTP_SENT",
                message: "OTP sent successfully",
                twilioStatus: verification.status,
            });
        }

        return res.status(500).json({ success: false, message: "Invalid NODE_ENV configuration" });
    } catch (error) {
        console.error("Send OTP Error:", error);
        return res.status(500).json({ success: false, message: "Failed to send OTP" });
    }
};


const OTP_ATTEMPTS = 3;
const OTP_DURATION = 10 * 60 * 1000;
const attempts = new Map();

export const verifyOtp = async (req, res) => {
    try {
        const { mobileNumber, otp, invitationToken } = req.body || {};

        // 1. Validate input
        if (!mobileNumber || !otp || !invitationToken) {
            return res.status(400).json({
                success: false,
                message: "Mobile number, OTP and invitation token are required",
            });
        }

        // 2. Validate OTP format up front (mirrors login)
        const otpValue = String(otp).trim();
        if (!/^\d{6}$/.test(otpValue)) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid 6-digit OTP",
            });
        }

        // 3. Normalize mobile number — same rules as login
        let phoneNumber = String(mobileNumber).trim();

        if (phoneNumber.startsWith("+1")) {
            // already normalized
        } else if (phoneNumber.startsWith("+91")) {
            // already normalized
        } else if (phoneNumber.startsWith("91") && phoneNumber.length === 12) {
            phoneNumber = `+${phoneNumber}`;
        } else if (phoneNumber.startsWith("1") && phoneNumber.length === 11) {
            phoneNumber = `+${phoneNumber}`;
        } else if (/^[6-9]\d{9}$/.test(phoneNumber)) {
            phoneNumber = `+91${phoneNumber}`;
        } else if (/^[2-9]\d{9}$/.test(phoneNumber)) {
            phoneNumber = `+1${phoneNumber}`;
        } else {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid mobile number",
            });
        }

        const isIndian = /^\+91[6-9]\d{9}$/.test(phoneNumber);
        const isUS = /^\+1[2-9]\d{9}$/.test(phoneNumber);

        if (!isIndian && !isUS) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid Indian or US mobile number",
            });
        }

        // 4. CHECK EXISTING LOCK (before Twilio — same as login)
        const attemptData = attempts.get(phoneNumber);

        if (attemptData?.lockedUntil) {
            const remainingTime = attemptData.lockedUntil - Date.now();

            if (remainingTime > 0) {
                return res.status(429).json({
                    success: false,
                    message:
                        "Too many incorrect OTP attempts. Please try again after 10 minutes.",
                    attemptsRemaining: 0,
                    lockedUntil: new Date(attemptData.lockedUntil).toISOString(),
                    retryAfterSeconds: Math.ceil(remainingTime / 1000),
                });
            }

            attempts.delete(phoneNumber);
        }

        // 5. VERIFY OTP (same env split as before; no bypass in prod)
        let isOtpValid = false;

        if (process.env.NODE_ENV === "development") {
            isOtpValid = otpValue === "123456";
        } else if (process.env.NODE_ENV === "production") {
            // Keep your existing prod rule: US numbers only for registration.
            if (!phoneNumber.startsWith("+1")) {
                return res.status(400).json({
                    success: false,
                    message: "Only US mobile numbers are allowed",
                });
            }

            const verificationCheck = await twilioClient.verify.v2
                .services(process.env.TWILIO_VERIFY_SID)
                .verificationChecks.create({
                    to: phoneNumber,
                    code: otpValue,
                });

            isOtpValid = verificationCheck.status === "approved";
        } else {
            return res.status(500).json({
                success: false,
                message: "Unsupported server environment",
            });
        }

        // 6. HANDLE INCORRECT OTP — identical shape to login
        if (!isOtpValid) {
            const currentData = attempts.get(phoneNumber) || {
                attempts: 0,
                lockedUntil: null,
            };

            currentData.attempts += 1;
            const attemptsRemaining = OTP_ATTEMPTS - currentData.attempts;

            if (currentData.attempts >= OTP_ATTEMPTS) {
                currentData.lockedUntil = Date.now() + OTP_DURATION;
                attempts.set(phoneNumber, currentData);

                return res.status(429).json({
                    success: false,
                    message:
                        "You have entered an incorrect OTP 3 times. Please try again after 10 minutes.",
                    attemptsRemaining: 0,
                    lockedUntil: new Date(currentData.lockedUntil).toISOString(),
                    retryAfterSeconds: 600,
                });
            }

            attempts.set(phoneNumber, currentData);

            return res.status(400).json({
                success: false,
                message: `Incorrect code, please try again. ${attemptsRemaining} attempt${attemptsRemaining === 1 ? "" : "s"
                    } remaining.`,
                attemptsRemaining,
            });
        }

        // ===== OTP is valid =====

        // 7. Prevent registration if already registered.
        const existingUser = await User.findOne({ mobile: phoneNumber }).select("_id");

        if (existingUser) {
            // OTP was correct — clear the counter either way.
            attempts.delete(phoneNumber);
            return res.status(409).json({
                success: false,
                status: "ALREADY_REGISTERED",
                message:
                    "An account already exists with this mobile number. Please log in.",
            });
        }

        // 8. Resolve the invitation
        let referrerId = null;

        const invitedUser = await User.findOne({
            inviteToken: invitationToken,
        }).select("_id");

        if (invitedUser) {
            referrerId = invitedUser._id;
        } else {
            const tokenHash = crypto
                .createHash("sha256")
                .update(invitationToken)
                .digest("hex");

            const smsInvite = await ReferralInvitation.findOne({
                tokenHash,
                status: "PENDING",
                expiresAt: { $gt: new Date() },
            }).select("referrerId");

            if (smsInvite) {
                referrerId = smsInvite.referrerId;
            }
        }

        const referral = await Referral.findOne({ mobile: phoneNumber });

        if (!referrerId && referral) {
            referrerId = referral.referredBy;
        }

        if (!referrerId) {
            // OTP correct, invite bad → clear so a broken link doesn't burn attempts.
            attempts.delete(phoneNumber);
            return res.status(400).json({
                success: false,
                message:
                    "Your invitation is invalid or expired. Please use a valid invite link.",
            });
        }

        if (
            referral &&
            referral.referredBy.toString() !== referrerId.toString()
        ) {
            attempts.delete(phoneNumber);
            return res.status(400).json({
                success: false,
                message:
                    "This mobile number is associated with a different referrer.",
            });
        }

        const referrerExists = await User.exists({ _id: referrerId });
        if (!referrerExists) {
            attempts.delete(phoneNumber);
            return res.status(400).json({
                success: false,
                message: "The referring account could not be found.",
            });
        }

        // 9. Mark referral verified
        if (referral) {
            referral.status = "Verified";
            await referral.save();
        } else {
            await Referral.create({
                referredBy: referrerId,
                mobile: phoneNumber,
                status: "Verified",
            });
        }

        // 10. Invalidate older incomplete registration sessions
        await registrationSession.deleteMany({
            mobile: phoneNumber,
            completedAt: null,
        });

        // 11. Create registration credential
        const { credential } = await createRegistrationSession({
            mobile: phoneNumber,
            referredBy: referrerId,
        });

        // 12. Success → clear counter
        attempts.delete(phoneNumber);

        return res.status(200).json({
            success: true,
            message: "OTP verified successfully",
            registrationCredential: credential,
            expiresIn: 900,
        });
    } catch (error) {
        console.error("Verify OTP Error:", error);

        return res.status(500).json({
            success: false,
            message: "Unable to verify OTP. Please try again.",
        });
    }
};

const login = async (req, res) => {
    try {
        const { email, password } = req.body;

        const user = await User.findOne({ email });
        if (!user) {
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials'
            });
        }

        const isMatch = await bcrypt.compare(password, user.password);
        if (!isMatch) {
            return res.status(401).json({
                success: false,
                message: 'Invalid credentials'
            });
        }

        const token = createJWT(user._id, user.email);

        res.json({
            success: true,
            message: 'Login successful',
            token,
            user: {
                id: user._id,
                firstName: user.firstName,
                lastName: user.lastName,
                email: user.email,
                profileImage: user.profileImage,
                gender: user.gender,
                mobile: user.mobile,
                bio: user.bio,
                city: user.city,
                language: user.language,
                dob: user.dob,
                role: user.role,
                referralCode: user.referralCode,
                referredBy: user.referredBy,
                refApprove: user.refApprove,
                completedRideCount: user.completedRideCount
            }
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

export const sendLoginOtp = async (req, res) => {
    try {
        const { mobileNumber } = req.body;

        if (!mobileNumber) {
            return res.status(400).json({
                success: false,
                message: "Mobile number is required",
            });
        }

        // =====================================================
        // NORMALIZE MOBILE NUMBER
        // =====================================================

        let phoneNumber = mobileNumber.toString().trim();

        console.log(phoneNumber, 'phoneNumber');

        // Detect country based on input (works in ALL environments)
        if (phoneNumber.startsWith("+1")) {
            // Already correct US
        } else if (phoneNumber.startsWith("+91")) {
            // Already correct India
        } else if (
            phoneNumber.startsWith("91") &&
            phoneNumber.length === 12
        ) {
            phoneNumber = `+${phoneNumber}`;
        } else if (
            phoneNumber.startsWith("1") &&
            phoneNumber.length === 11
        ) {
            phoneNumber = `+${phoneNumber}`;
        } else if (/^[6-9]\d{9}$/.test(phoneNumber)) {
            // 10-digit Indian number
            phoneNumber = `+91${phoneNumber}`;
        } else if (/^[2-9]\d{9}$/.test(phoneNumber)) {
            // 10-digit US number
            phoneNumber = `+1${phoneNumber}`;
        } else {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid mobile number",
            });
        }

        // Final validation — accept EITHER US or India
        const isIndian = /^\+91[6-9]\d{9}$/.test(phoneNumber);
        const isUS = /^\+1[2-9]\d{9}$/.test(phoneNumber);

        if (!isIndian && !isUS) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid Indian or US mobile number",
            });
        }

        // =====================================================
        // CHECK REFERRAL
        // =====================================================

        const referral = await Referral.findOne({
            mobile: phoneNumber,
        });

        // =====================================================
        // NO REFERRAL
        // =====================================================

        if (!referral) {
            return res.status(404).json({
                success: false,
                status: "NOT_FOUND",
                message:
                    "No referral found for this mobile number. Please get a referral to sign up.",
            });
        }

        // =====================================================
        // WAITING REFERRAL
        // =====================================================

        if (referral.status === "Waiting") {
            return res.status(500).json({
                success: false,
                status: "Waiting",
                message: "Signup to login",
            });
        }

        // =====================================================
        // VERIFIED REFERRAL
        // =====================================================

        if (referral.status === "Verified") {

            const user = await User.findOne({
                mobile: phoneNumber,
            });

            if (!user) {
                return res.status(403).json({
                    success: false,
                    status: "VERIFIED_NOT_REGISTERED",
                    message:
                        "Your referral is verified. Please complete your registration.",
                });
            }

            // -------------------------------------------------
            // USER ACCOUNT STATUS
            // -------------------------------------------------

            if (user.refApprove === "Waiting") {
                return res.status(403).json({
                    success: false,
                    status: "WAITING",
                    message:
                        "Your account is not approved yet. Please wait for approval.",
                });
            }

            if (user.refApprove === "Blocked") {
                return res.status(403).json({
                    success: false,
                    status: "BLOCKED",
                    message:
                        "Your account is blocked. Please contact support.",
                });
            }

            // =================================================
            // SEND LOGIN OTP
            // =================================================

            // DEV bypass
            if (process.env.NODE_ENV === "development") {
                const developmentOtp = "123456";

                console.log("====================================");
                console.log("DEVELOPMENT LOGIN OTP");
                console.log("Mobile:", phoneNumber);
                console.log("OTP:", developmentOtp);
                console.log("====================================");

                return res.status(200).json({
                    success: true,
                    status: "OTP_SENT",
                    message: "OTP sent successfully",
                    development: true,
                });
            }

            // PROD bypass for test number — fixed (string compare)
            // if (
            //     process.env.NODE_ENV === "production" &&
            //     ["+19600698332", "+19600698331"].includes(phoneNumber)
            // ) {
            //     console.log("====================================");
            //     console.log("PRODUCTION TEST OTP");
            //     console.log("Mobile:", phoneNumber);
            //     console.log("OTP:", "123456");
            //     console.log("====================================");

            //     return res.status(200).json({
            //         success: true,
            //         status: "OTP_SENT",
            //         message: "OTP sent successfully",
            //         development: true,
            //     });
            // }

            // Real Twilio send
            await twilioClient.verify.v2
                .services(process.env.TWILIO_VERIFY_SID)
                .verifications
                .create({
                    to: phoneNumber,
                    channel: "sms",
                });

            console.log(phoneNumber, 'phoneNumber');

            return res.status(200).json({
                success: true,
                status: "OTP_SENT",
                message: "OTP sent successfully",
            });
        }

        // =====================================================
        // UNKNOWN REFERRAL STATUS
        // =====================================================

        return res.status(403).json({
            success: false,
            status: referral.status,
            message:
                "Your referral is not eligible for login. Please contact support.",
        });

    } catch (error) {
        console.error("Send Login OTP Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to process login request",
        });
    }
};


const MAX_OTP_ATTEMPTS = 3;
const OTP_LOCK_DURATION = 10 * 60 * 1000; // 10 minutes

// Temporary in-memory OTP attempt storage
// Key: normalized mobile number
// Value: { attempts, lockedUntil }
const otpAttempts = new Map();

export const verifyLoginOtp = async (req, res) => {
    try {
        const { mobileNumber, otp } = req.body;

        if (!mobileNumber || !otp) {
            return res.status(400).json({
                success: false,
                message: "Mobile number and OTP are required",
            });
        }

        const otpValue = otp.toString().trim();

        if (!/^\d{6}$/.test(otpValue)) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid 6-digit OTP",
            });
        }

        // =====================================================
        // NORMALIZE MOBILE NUMBER (country-agnostic, all envs)
        // =====================================================

        let phoneNumber = mobileNumber.toString().trim();

        if (phoneNumber.startsWith("+1")) {
        } else if (phoneNumber.startsWith("+91")) {
        } else if (phoneNumber.startsWith("91") && phoneNumber.length === 12) {
            phoneNumber = `+${phoneNumber}`;
        } else if (phoneNumber.startsWith("1") && phoneNumber.length === 11) {
            phoneNumber = `+${phoneNumber}`;
        } else if (/^[6-9]\d{9}$/.test(phoneNumber)) {
            phoneNumber = `+91${phoneNumber}`;
        } else if (/^[2-9]\d{9}$/.test(phoneNumber)) {
            phoneNumber = `+1${phoneNumber}`;
        } else {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid mobile number",
            });
        }

        const isIndian = /^\+91[6-9]\d{9}$/.test(phoneNumber);
        const isUS = /^\+1[2-9]\d{9}$/.test(phoneNumber);

        if (!isIndian && !isUS) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid Indian or US mobile number",
            });
        }

        // =====================================================
        // CHECK EXISTING LOCK
        // =====================================================

        const attemptData = otpAttempts.get(phoneNumber);

        if (attemptData?.lockedUntil) {
            const remainingTime = attemptData.lockedUntil - Date.now();

            if (remainingTime > 0) {
                return res.status(429).json({
                    success: false,
                    message:
                        "Too many incorrect OTP attempts. Please try again after 10 minutes.",
                    attemptsRemaining: 0,
                    lockedUntil: new Date(attemptData.lockedUntil).toISOString(),
                    retryAfterSeconds: Math.ceil(remainingTime / 1000),
                });
            }

            otpAttempts.delete(phoneNumber);
        }

        // =====================================================
        // FIND USER
        // =====================================================

        const user = await User.findOne({ mobile: phoneNumber });

        if (!user) {
            return res.status(404).json({
                success: false,
                message:
                    "No account found with this mobile number. Please sign up first.",
            });
        }

        // =====================================================
        // ACCOUNT STATUS
        // =====================================================

        if (user.refApprove === "Waiting") {
            return res.status(403).json({
                success: false,
                message:
                    "Your account is not approved yet. Please wait for approval.",
            });
        }

        if (user.refApprove === "Blocked") {
            return res.status(403).json({
                success: false,
                message: "Your account is blocked. Please contact support.",
            });
        }

        if (user.refApprove === "Rejected") {
            return res.status(403).json({
                success: false,
                message: "Your account is Rejected. Please contact referrer.",
            });
        }

        // =====================================================
        // VERIFY OTP
        // =====================================================

        let isOtpValid = false;

        if (process.env.NODE_ENV === "development") {
            isOtpValid = otpValue === "123456";
        } else if (process.env.NODE_ENV === "production") {

            // PROD bypass for test number — fixed string compare
            // if (phoneNumber === "+19600698332" || "+19600698331") {
            //     isOtpValid = otpValue === "123456";
            // } else {
                const verificationCheck =
                    await twilioClient.verify.v2
                        .services(process.env.TWILIO_VERIFY_SID)
                        .verificationChecks
                        .create({
                            to: phoneNumber,
                            code: otpValue,
                        });

                isOtpValid = verificationCheck.status === "approved";
            // }
        } else {
            return res.status(500).json({
                success: false,
                message: "Unsupported server environment",
            });
        }

        // =====================================================
        // HANDLE INCORRECT OTP
        // =====================================================

        if (!isOtpValid) {
            const currentData = otpAttempts.get(phoneNumber) || {
                attempts: 0,
                lockedUntil: null,
            };

            currentData.attempts += 1;

            const attemptsRemaining = MAX_OTP_ATTEMPTS - currentData.attempts;

            if (currentData.attempts >= MAX_OTP_ATTEMPTS) {
                currentData.lockedUntil = Date.now() + OTP_LOCK_DURATION;
                otpAttempts.set(phoneNumber, currentData);

                return res.status(429).json({
                    success: false,
                    message:
                        "You have entered an incorrect OTP 3 times. Please try again after 10 minutes.",
                    attemptsRemaining: 0,
                    lockedUntil: new Date(currentData.lockedUntil).toISOString(),
                    retryAfterSeconds: 600,
                });
            }

            otpAttempts.set(phoneNumber, currentData);

            return res.status(400).json({
                success: false,
                message: "Incorrect code, please try again",
                attemptsRemaining,
            });
        }

        otpAttempts.delete(phoneNumber);

        // =====================================================
        // CREATE JWT
        // =====================================================

        const token = createJWT(user._id, user.mobile);

        // =====================================================
        // SUCCESS RESPONSE
        // =====================================================

        return res.status(200).json({
            success: true,
            message: "Login successful",
            token,
            user: {
                id: user._id,
                firstName: user.firstName,
                lastName: user.lastName,
                email: user.email,
                profileImage: user.profileImage,
                gender: user.gender,
                mobile: user.mobile,
                bio: user.bio,
                dob: user.dob,
                role: user.role,
                referralCode: user.referralCode,
                referredBy: user.referredBy,
                refApprove: user.refApprove,
                completedRideCount: user.completedRideCount,
            },
        });

    } catch (error) {
        console.error("Verify Login OTP Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to verify OTP",
        });
    }
};


const forgotPassword = async (req, res) => {
    try {
        // Frontend sends: mobileNumber: "+919876543210"
        const { mobileNumber } = req.body;
        if (!mobileNumber) {
            return res.status(400).json({
                success: false,
                message: "Mobile number is required",
            });
        }

        // Remove spaces if any
        const phoneNumber = mobileNumber.replace(/\s/g, "");

        if (!/^\+\d{11,15}$/.test(phoneNumber)) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid mobile number",
            });
        }

        const mobile = phoneNumber;

        // console.log(mobile)

        // Find user
        const user = await User.findOne({ mobile });

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "No account found with this mobile number",
            });
        }

        // Send OTP through Twilio Verify
        const verification = await twilioClient.verify.v2
            .services(process.env.TWILIO_VERIFY_SID)
            .verifications.create({
                to: phoneNumber,
                channel: "sms",
            });

        return res.status(200).json({
            success: true,
            message: "OTP sent to your mobile number",
            status: verification.status,
        });

    } catch (error) {
        console.error("Forgot password error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to send OTP",
        });
    }
};
const verifyOTP = async (req, res) => {
    try {
        const { email, otp } = req.body;

        const otpRecord = await OTP.findOne({
            email,
            otp,
            used: false,
            expiresAt: { $gt: new Date() }
        });

        if (!otpRecord) {
            return res.status(400).json({
                success: false,
                message: 'Invalid or expired OTP'
            });
        }

        otpRecord.used = true;
        await otpRecord.save();

        const resetToken = jwt.sign(
            { email, otpId: otpRecord._id },
            process.env.JWT_SECRET,
            { expiresIn: '15m' }
        );

        res.json({
            success: true,
            message: 'OTP verified successfully',
            token: resetToken
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message
        });
    }
};



const resetPassword = async (req, res) => {
    try {
        const {
            mobileNumber,
            token,
            newPassword,
        } = req.body;


        if (!mobileNumber || !token || !newPassword) {
            return res.status(400).json({
                success: false,
                message:
                    "Mobile number, token and new password are required",
            });
        }

        // -----------------------------------
        // Verify JWT
        // -----------------------------------
        let decoded;

        try {
            decoded = jwt.verify(
                token,
                process.env.JWT_SECRET
            );
        } catch (error) {
            console.error(
                "JWT verification error:",
                error.message
            );

            return res.status(401).json({
                success: false,
                message: "Invalid or expired token",
            });
        }
        // -----------------------------------
        // Check token purpose
        // -----------------------------------
        if (decoded.purpose !== "password_reset") {
            return res.status(401).json({
                success: false,
                message: "Invalid reset token",
            });
        }

        // -----------------------------------
        // Normalize mobile number
        // -----------------------------------
        const normalizedMobile = mobileNumber


        // -----------------------------------
        // Compare mobile numbers
        // -----------------------------------
        if (
            decoded.mobileNumber !== normalizedMobile
        ) {
            return res.status(401).json({
                success: false,
                message:
                    "Invalid token for this mobile number",
            });
        }

        // -----------------------------------
        // Find user
        // -----------------------------------
        const user = await User.findOne({
            mobile: normalizedMobile,
        });

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        // -----------------------------------
        // Hash new password
        // -----------------------------------
        const salt = await bcrypt.genSalt(10);

        user.password = await bcrypt.hash(
            newPassword,
            salt
        );

        await user.save();

        return res.status(200).json({
            success: true,
            message: "Password reset successfully",
        });

    } catch (error) {
        console.error(
            "Reset password error:",
            error
        );

        return res.status(500).json({
            success: false,
            message: "Failed to reset password",
        });
    }
};

const resendOTP = async (req, res) => {
    try {
        const { email } = req.body;
        const user = await User.findOne({ email });
        if (!user) {
            return res.status(404).json({
                success: false,
                message: 'No account found with this email'
            });
        }

        await OTP.deleteMany({ email, used: false });

        const otp = generateOTP();
        const token = generateToken();

        await OTP.create({
            email,
            otp,
            token,
            expiresAt: new Date(Date.now() + 10 * 60 * 1000)
        });

        await sendOTPEmail(email, otp, 'reset your password');

        res.json({
            success: true,
            message: 'New OTP sent to your email',
            devMode: process.env.NODE_ENV === 'development' ? { otp } : undefined
        });

    } catch (error) {
        res.status(500).json({
            success: false,
            message: error.message
        });
    }
};

export const verifyForgotPasswordOtp = async (req, res) => {
    try {
        const { mobileNumber, otp } = req.body;
        if (!mobileNumber || !otp) {
            return res.status(400).json({
                success: false,
                message: "Mobile number and OTP are required",
            });
        }

        // -----------------------------------
        // Prepare phone number for Twilio
        // -----------------------------------
        const phoneNumber = mobileNumber.startsWith("+")
            ? mobileNumber
            : `+91${mobileNumber}`;
        // -----------------------------------
        // Verify OTP using Twilio
        // -----------------------------------
        const verificationCheck = await twilioClient.verify.v2
            .services(process.env.TWILIO_VERIFY_SID)
            .verificationChecks.create({
                to: phoneNumber,
                code: otp,
            });


        if (verificationCheck.status !== "approved") {
            return res.status(400).json({
                success: false,
                message: "Invalid or expired OTP",
            });
        }

        // -----------------------------------
        // Get 10-digit number for MongoDB
        // -----------------------------------
        const mobile = phoneNumber;


        // -----------------------------------
        // Find user
        // -----------------------------------
        const user = await User.findOne({
            mobile: mobile,
        });


        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        // -----------------------------------
        // Create password reset token
        // -----------------------------------
        const resetToken = jwt.sign(
            {
                mobileNumber: mobile,
                purpose: "password_reset",
            },
            process.env.JWT_SECRET,
            {
                expiresIn: "10m",
            }
        );

        // console.log(
        //     "Reset token generated:",
        //     resetToken
        // );

        return res.status(200).json({
            success: true,
            message: "OTP verified successfully",
            token: resetToken,
        });

    } catch (error) {
        console.error(
            "Forgot Password OTP verification error:",
            error
        );

        return res.status(400).json({
            success: false,
            message: "Invalid or expired OTP",
        });
    }
};


const normalizeChangeMobileNumber = (mobileNumber) => {
    let phoneNumber = mobileNumber.toString().trim();

    if (process.env.NODE_ENV === "development") {
        if (phoneNumber.startsWith("+91")) {
            // Already normalized
        } else if (
            phoneNumber.startsWith("91") &&
            phoneNumber.length === 12
        ) {
            phoneNumber = `+${phoneNumber}`;
        } else {
            phoneNumber = `+91${phoneNumber}`;
        }

        if (!/^\+91[6-9]\d{9}$/.test(phoneNumber)) {
            return null;
        }
    } else if (process.env.NODE_ENV === "production") {
        if (phoneNumber.startsWith("+1")) {
            // Already normalized
        } else if (
            phoneNumber.startsWith("1") &&
            phoneNumber.length === 11
        ) {
            phoneNumber = `+${phoneNumber}`;
        } else {
            phoneNumber = `+1${phoneNumber}`;
        }

        if (!/^\+1[2-9]\d{9}$/.test(phoneNumber)) {
            return null;
        }
    } else {
        return null;
    }

    return phoneNumber;
};

export const sendChangeMobileOtp = async (req, res) => {
    try {
        const { mobileNumber } = req.body;
        const userId = req.user?.userId;

        // AUTHENTICATION
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
        }

        // ENVIRONMENT VALIDATION
        if (
            !["development", "production"].includes(process.env.NODE_ENV)
        ) {
            return res.status(500).json({
                success: false,
                message: "Invalid NODE_ENV configuration",
            });
        }

        // REQUIRED FIELD
        if (!mobileNumber) {
            return res.status(400).json({
                success: false,
                message: "New mobile number is required",
            });
        }

        // NORMALIZE AND VALIDATE NUMBER
        const phoneNumber = normalizeChangeMobileNumber(mobileNumber);

        if (!phoneNumber) {
            return res.status(400).json({
                success: false,
                message:
                    process.env.NODE_ENV === "development"
                        ? "Please enter a valid Indian mobile number"
                        : "Please enter a valid US mobile number",
            });
        }

        // FIND CURRENT USER
        const user = await User.findById(userId);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        // CHECK SAME NUMBER
        if (user.mobile === phoneNumber) {
            return res.status(400).json({
                success: false,
                message:
                    "New mobile number must be different from your current number",
            });
        }

        // CHECK USER COLLECTION
        const existingUser = await User.findOne({
            mobile: phoneNumber,
            _id: { $ne: userId },
        });

        if (existingUser) {
            return res.status(409).json({
                success: false,
                status: "ALREADY_USED",
                message:
                    "This mobile number is already registered with another account.",
            });
        }

        // CHECK REFERRAL COLLECTION
        const existingReferral = await Referral.findOne({
            mobile: phoneNumber,
        });

        if (existingReferral) {
            return res.status(409).json({
                success: false,
                status: "ALREADY_USED",
                message:
                    "This mobile number is already associated with a referral.",
            });
        }

        // DEVELOPMENT OTP
        if (process.env.NODE_ENV === "development") {
            console.log("=================================");
            console.log("Development Change Mobile OTP");
            console.log("User:", userId);
            console.log("New Mobile:", phoneNumber);
            console.log("OTP: 123456");
            console.log("=================================");

            return res.status(200).json({
                success: true,
                status: "OTP_SENT",
                message: "OTP sent successfully",
                development: true,
            });
        }

        // PRODUCTION OTP
        const verification = await twilioClient.verify.v2
            .services(process.env.TWILIO_VERIFY_SID)
            .verifications.create({
                to: phoneNumber,
                channel: "sms",
            });

        return res.status(200).json({
            success: true,
            status: "OTP_SENT",
            message: "OTP sent successfully",
            twilioStatus: verification.status,
        });
    } catch (error) {
        console.error("Send Change Mobile OTP Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to send OTP",
        });
    }
};


export const verifyChangeMobileOtp = async (req, res) => {
    try {
        const { mobileNumber, otp } = req.body;
        const userId = req.user?.userId;

        // AUTHENTICATION
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Unauthorized",
            });
        }

        // ENVIRONMENT VALIDATION
        if (
            !["development", "production"].includes(process.env.NODE_ENV)
        ) {
            return res.status(500).json({
                success: false,
                message: "Invalid NODE_ENV configuration",
            });
        }

        // REQUIRED FIELDS
        if (!mobileNumber || !otp) {
            return res.status(400).json({
                success: false,
                message: "Mobile number and OTP are required",
            });
        }

        const otpValue = otp.toString().trim();

        // VALIDATE OTP FORMAT
        if (!/^\d{6}$/.test(otpValue)) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid 6-digit OTP",
            });
        }

        // NORMALIZE AND VALIDATE PHONE NUMBER
        const phoneNumber = normalizeChangeMobileNumber(mobileNumber);

        if (!phoneNumber) {
            return res.status(400).json({
                success: false,
                message:
                    process.env.NODE_ENV === "development"
                        ? "Please enter a valid Indian mobile number"
                        : "Please enter a valid US mobile number",
            });
        }

        // FIND CURRENT USER
        const user = await User.findById(userId);

        if (!user) {
            return res.status(404).json({
                success: false,
                message: "User not found",
            });
        }

        // CHECK SAME NUMBER
        if (user.mobile === phoneNumber) {
            return res.status(400).json({
                success: false,
                message:
                    "New mobile number must be different from your current number",
            });
        }

        // VERIFY OTP
        if (process.env.NODE_ENV === "development") {
            if (otpValue !== "123456") {
                return res.status(400).json({
                    success: false,
                    message: "Incorrect code, please try again",
                });
            }
        } else {
            const verificationCheck = await twilioClient.verify.v2
                .services(process.env.TWILIO_VERIFY_SID)
                .verificationChecks.create({
                    to: phoneNumber,
                    code: otpValue,
                });

            if (verificationCheck.status !== "approved") {
                return res.status(400).json({
                    success: false,
                    message: "Incorrect code, please try again",
                });
            }
        }

        // CHECK NUMBER AVAILABILITY AGAIN
        const existingUser = await User.findOne({
            mobile: phoneNumber,
            _id: { $ne: userId },
        });

        if (existingUser) {
            return res.status(409).json({
                success: false,
                status: "ALREADY_USED",
                message:
                    "This mobile number is already registered with another account.",
            });
        }

        const existingReferral = await Referral.findOne({
            mobile: phoneNumber,
        });

        if (existingReferral) {
            return res.status(409).json({
                success: false,
                status: "ALREADY_USED",
                message:
                    "This mobile number is already associated with a referral.",
            });
        }

        // FIND REFERRAL LINKED TO THE CURRENT NUMBER
        const referral = await Referral.findOne({
            mobile: user.mobile,
        });

        if (!referral) {
            return res.status(404).json({
                success: false,
                message:
                    "Referral record not found for your current mobile number.",
            });
        }

        // UPDATE USER MOBILE
        user.mobile = phoneNumber;
        await user.save();

        // UPDATE REFERRAL MOBILE
        referral.mobile = phoneNumber;
        await referral.save();

        return res.status(200).json({
            success: true,
            status: "MOBILE_CHANGED",
            message: "Mobile number changed successfully",
            mobile: phoneNumber,
        });
    } catch (error) {
        console.error("Verify Change Mobile OTP Error:", error);

        return res.status(500).json({
            success: false,
            message: "Failed to change mobile number",
        });
    }
};

export {
    register,
    login,
    forgotPassword,
    verifyOTP,
    resetPassword,
    resendOTP,
    sendOtp
};