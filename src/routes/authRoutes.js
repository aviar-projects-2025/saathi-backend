import express from "express";

import {
  register,
  login,
  forgotPassword,
  resetPassword,
  resendOTP,
  sendOtp,
  verifyOtp,
  verifyForgotPasswordOtp,
  sendLoginOtp,
  verifyLoginOtp,
  sendChangeMobileOtp,
  verifyChangeMobileOtp,
} from "../controller/authController.js";

import {
  verifyToken,
} from "../middleware/auth.js";

import {
  otpSendLimiter,
  otpVerifyLimiter,
  emailOtpLimiter,
} from "../middleware/rateLimiter.js";

const router = express.Router();

router.post("/register", register);

router.post("/login", login);

// LOGIN OTP

router.post(
  "/login/send-otp",
  otpSendLimiter,
  sendLoginOtp
);

router.post(
  "/login/verify-otp",
  otpVerifyLimiter,
  verifyLoginOtp
);

// FORGOT PASSWORD

router.post(
  "/forgot-password",
  otpSendLimiter,
  forgotPassword
);

router.post(
  "/forgot-password/verify-otp",
  otpVerifyLimiter,
  verifyForgotPasswordOtp
);

router.post(
  "/reset-password",
  resetPassword
);

// LEGACY EMAIL OTP

router.post(
  "/resend-otp",
  emailOtpLimiter,
  resendOTP
);

// REGISTRATION OTP

router.post(
  "/send-otp",
  otpSendLimiter,
  sendOtp
);

router.post(
  "/verify-otp",
  otpVerifyLimiter,
  verifyOtp
);

// CHANGE MOBILE OTP

router.post(
  "/send-change-mobile-otp",
  verifyToken,
  otpSendLimiter,
  sendChangeMobileOtp
);

router.post(
  "/verify-change-mobile-otp",
  verifyToken,
  otpVerifyLimiter,
  verifyChangeMobileOtp
);

export default router;