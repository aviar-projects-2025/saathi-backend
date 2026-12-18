import express from "express";
import cors from "cors";

import userRoutes from "./src/routes/userRoutes.js";
import rideRoutes from "./src/routes/rideRoutes.js";
import communityRoutes from "./src/routes/communityRoutes.js";
import referralRoutes from "./src/routes/referralRoutes.js";
import bookrideRouter from "./src/routes/bookrideRouter.js";
import likeRoutes from "./src/routes/likeRoutes.js";
import commentRoutes from "./src/routes/commentRoutes.js";
import notificationRoutes from "./src/routes/notificationRouter.js";
import authRoutes from "./src/routes/authRoutes.js";
import savePost from "./src/routes/savedPost.js";
import referralInvite from "./src/routes/referralInvite.js";
import travelBuddy from "./src/routes/travelBuddy.js";
import helpProposalRoutes from "./src/routes/helpProposalRoutes.js";
import s3Routes from "./src/routes/s3Routes.js";
import reviewRoutes from "./src/routes/reviewRouter.js";
import reportRoutes from "./src/routes/reportRouter.js";
import chatRoutes from "./src/chat/chat.routes.js";
import blockRoutes from "./src/chat/block.routes.js";

import {
  apiLimiter,
} from "./src/middleware/rateLimiter.js";

const app = express();

// Assumes one trusted reverse proxy.
// Verify this against your Render configuration.
app.set("trust proxy", 1);

app.disable("x-powered-by");

const allowedOrigins = [
  "http://localhost:5173",
  "https://saathi-frontend-sl8k.vercel.app",
  "https://saathirides.net",
];

app.use(
  cors({
    origin: function (origin, callback) {
      if (!origin) {
        return callback(null, true);
      }

      if (allowedOrigins.includes(origin)) {
        return callback(null, true);
      }

      return callback(
        new Error("Not allowed by CORS")
      );
    },

    credentials: true,

    exposedHeaders: [
      "RateLimit",
      "RateLimit-Policy",
      "Retry-After",
    ],
  })
);

// Apply general rate limiting before routes.
app.use("/api/v1", apiLimiter);

app.use(express.json());

app.use("/api/v1/bookride", bookrideRouter);
app.use("/api/v1/users", userRoutes);
app.use("/api/v1/rides", rideRoutes);
app.use("/api/v1/community", communityRoutes);
app.use("/api/v1/post-images", communityRoutes);
app.use("/api/v1/referrals", referralRoutes);
app.use("/api/v1/likes", likeRoutes);
app.use("/api/v1/community/likes", likeRoutes);
app.use("/api/v1/community/comments", commentRoutes);
app.use("/api/v1/notification", notificationRoutes);
app.use("/api/v1/auth", authRoutes);
app.use("/api/v1/save-post", savePost);
app.use("/api/v1/referralInvite", referralInvite);
app.use("/api/v1/travel-buddy", travelBuddy);
app.use("/api/v1/help-proposals", helpProposalRoutes);
app.use("/api/v1/s3", s3Routes);
app.use("/api/v1/reviews", reviewRoutes);
app.use("/api/v1/reports", reportRoutes);
app.use("/api/v1/chat", chatRoutes);
app.use("/api/v1/blocks", blockRoutes);

export default app;