import mongoose from "mongoose";
import dotenv from "dotenv";
import User from "./src/model/user.js";

dotenv.config();

const args = process.argv.slice(2);

const all = args.includes("--all");
const apply = args.includes("--apply");

const id = args.find(
    (arg) => !arg.startsWith("--")
);

const uri = process.env.DB_URI

const stats = {
    completedRideCount: 0,
    ratingCount: 0,
    ratingSum: 0,
    ratingAvg: 0,
};

async function main() {
    if (!uri) {
        throw new Error(
            "MongoDB connection URI missing in .env"
        );
    }

    if (
        args.some(
            (a) =>
                a.startsWith("--") &&
                !["--all", "--apply"].includes(a)
        )
    ) {
        throw new Error("Unknown option");
    }

    if (
        args.filter(a => !a.startsWith("--")).length > 1 ||
        (all && id) ||
        (!all && !/^[a-fA-F0-9]{24}$/.test(id || ""))
    ) {
        throw new Error(
            "Specify exactly one user ID or --all"
        );
    }

    await mongoose.connect(uri);

    const filter = all ? {} : { _id: id };

    console.log(
        "Database:",
        mongoose.connection.name
    );

    const count = await User.countDocuments(filter);

    console.log("Matching users:", count);

    if (!count) return;

    if (!apply) {
        console.log(
            "Dry run only. No data changed. Add --apply to reset."
        );
        return;
    }

    const result = await User.updateMany(
        filter,
        {
            $set: stats,
        },
        {
            runValidators: true,
        }
    );

    console.log("Matched:", result.matchedCount);
    console.log("Modified:", result.modifiedCount);
}

main()
    .catch((error) => {
        console.error("Reset failed:", error.message);
        process.exitCode = 1;
    })
    .finally(async () => {
        await mongoose.disconnect();
    });