
// import jwt from "jsonwebtoken";
// import mongoose from "mongoose";

// export const verifyToken = (req, res, next) => {
//   const authHeader = req.headers.authorization;

//   if (!authHeader || !authHeader.startsWith("Bearer ")) {
//     return res.status(401).json({
//       success: false,
//       message: "No token provided",
//     });
//   }

//   const token = authHeader.split(" ")[1];

//   try {
//     const decoded = jwt.verify(
//       token,
//       process.env.JWT_SECRET
//     );

//     const userId = decoded.userId || decoded.id;

//     if (
//       typeof userId !== "string" ||
//       !mongoose.isValidObjectId(userId)
//     ) {
//       return res.status(401).json({
//         success: false,
//         message: "Invalid user identity",
//       });
//     }

//     req.user = {
//       ...decoded,
//       id: userId,
//       userId: userId,
//     };

//     next();
//   } catch (error) {
//     return res.status(401).json({
//       success: false,
//       message: "Invalid or expired token",
//     });
//   }
// };


import jwt from "jsonwebtoken";
import mongoose from "mongoose";
export const verifyToken = (req,res,next) => {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith("Bearer ")) throw new Error();
    const decoded = jwt.verify(header.slice(7),process.env.JWT_SECRET);
    const id = decoded.userId || decoded.id || decoded._id;
    if (typeof id !== "string" || !mongoose.isValidObjectId(id)) throw new Error();
    req.user = {...decoded,id,userId:id};
    next();
  } catch { return res.status(401).json({success:false,message:"Invalid or missing token"}); }
};
