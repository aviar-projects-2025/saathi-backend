import express from "express";
import { createReport, getReceivedReports } from "../controller/report.js";
import { verifyToken } from "../middleware/auth.js";
const router = express.Router();
router.get("/me", verifyToken, getReceivedReports);
router.post("/", verifyToken, createReport);
export default router;