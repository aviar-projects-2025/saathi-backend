import Report from "../model/report.js";

export const createReportService = async (data) => {
  const { rideId, reporterId, reportedUserId, reason, details } = data;
  const existingReport = await Report.findOne({ rideId, reporterId, reportedUserId });
  if (existingReport) throw new Error("You have already reported this user for this ride");
  return await Report.create({ rideId, reporterId, reportedUserId, reason, details });
};

export const getReceivedReportsService = async (userId) => {
  return Report.find({ reportedUserId: userId })
    .select("_id reason status createdAt")
    .sort({ createdAt: -1 }).lean();
};