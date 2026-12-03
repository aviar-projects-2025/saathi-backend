import mongoose from 'mongoose'

const userSchema = new mongoose.Schema({
    firstName: {
        type: String,
        required: true,
    },
    lastName: {
        type: String,
        required: true,
    },
    profileImage: {
        type: String,
    },
    gender: {
        type: String,
    },
    mobile: {
        type: String,
        unique: true,
    },
    bio: {
        type: String,
    },
    zipcode: {
        type: String,
    },
    city: {
        type: String,
    },
    dob: {
        type: String,
        // required: true,
    },
    // password: {
    //     type: String,
    //     required: true,
    // },
    role: {
        type: String,
        enum: ["USER", "ADMIN"],
        default: "USER",
    },
    referralCode: {
        type: String,
        unique: true,
        required: true,
    },

    inviteToken: {
        type: String,
        unique: true,
        // No default: null
    },

    referredBy: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        default: null,
        required: true,
    },
    refApprove: {
        type: String,
        enum: ["Approved", "Waiting", 'Declined'],
        default: "Waiting",
    },
    completedRideCount: {
        type: Number,
        default: 0,
    },
    imagePublicId: {
        type: String,
    },
    isMessageApproved: {
        type: Boolean,
        default: false
    },
    messageNumber: {
        type: String,
    },
    language: {
        type: [String],
    },
    // in models/User.js — inside userSchema
    ratingAvg:   { type: Number, default: 0 },
    ratingCount: { type: Number, default: 0 },
    ratingSum:   { type: Number, default: 0 },
    // isVerified: {
    //   type: Boolean,
    //   default: false,
    // },
}, {
    timestamps: true
})

const User = mongoose.model("User", userSchema);

export default User;