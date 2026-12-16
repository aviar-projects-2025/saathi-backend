
import { createReportService, getReceivedReportsService } from "../service/report.js";

export const createReport = async (req, res) => {
  try {
    const reporterId = req.user?.userId || req.user?.id;
    if (!reporterId) return res.status(401).json({ success: false, message: "Unauthorized" });
    const { rideId, reportedUserId, reason, details } = req.body;
    if (!rideId || !reportedUserId || !reason) {
      return res.status(400).json({ success: false, message: "Missing required fields" });
    }
    const report = await createReportService({ rideId, reporterId, reportedUserId, reason, details });
    return res.status(201).json({ success: true, message: "Report submitted successfully", data: report });
  } catch (error) {
    return res.status(400).json({ success: false, message: error.message });
  }
};

export const getReceivedReports = async (req, res) => {
  try {
    const userId = req.user?.userId || req.user?.id;
    if (!userId) return res.status(401).json({ success: false, message: "Unauthorized" });
    const reports = await getReceivedReportsService(userId);
    return res.status(200).json({ success: true, data: reports, count: reports.length });
  } catch (error) {
    console.error("Failed to load received reports", error);
    return res.status(500).json({ success: false, message: "Could not load reports" });
  }
};