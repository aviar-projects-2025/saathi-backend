// scripts/backfill-ratings.js
import "dotenv/config";     
import mongoose from "mongoose";
import Review from "../model/review.js";
import User from "../model/user.js";

async function run() {
    await mongoose.connect(process.env.DB_URI);
    const ids = await Review.distinct("revieweeId");
    for (const id of ids) {
        const [agg] = await Review.aggregate([
            { $match: { revieweeId: new mongoose.Types.ObjectId(String(id)) } },
            { $group: { _id: "$revieweeId", count: { $sum: 1 }, sum: { $sum: "$rating" }, avg: { $avg: "$rating" } } },
        ]);
        const count = agg?.count ?? 0;
        const sum = agg?.sum ?? 0;
        const avg = agg?.avg ?? 0;
        await User.updateOne(
            { _id: id },
            { $set: { ratingCount: count, ratingSum: sum, ratingAvg: Number(avg.toFixed(2)) } }
        );
    }
    console.log(`Backfilled ${ids.length} users`);
    await mongoose.disconnect();
}
run();