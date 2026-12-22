const jwt = require("jsonwebtoken");
const { User } = require("../models");
const Admin = require("../models/Admin.model");
const { AppError } = require("./errorHandler");

const protect = async (req, res, next) => {
  try {
    let token;

    // Check for token in headers
    if (
      req.headers.authorization &&
      req.headers.authorization.startsWith("Bearer")
    ) {
      token = req.headers.authorization.split(" ")[1];
    }

    // Make sure token exists
    if (!token) {
      return next(new AppError("Not authorized to access this route", 401));
    }

    try {
      // Verify token
      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      // Handle admin users from Admin model
      if (decoded.isAdmin && !decoded.mobile) {
        const admin = await Admin.findById(decoded.id);

        if (!admin) {
          return next(new AppError("Admin not found", 404));
        }

        if (!admin.isActive) {
          // console.log(
          //   "🔐 AUTH DEBUG - Admin account deactivated:",
          //   admin.email
          // );
          return next(new AppError("Admin account is deactivated", 403));
        }

        // console.log("🔐 AUTH DEBUG - Admin authenticated:", {
        //   email: admin.email,
        //   id: admin._id,
        //   role: admin.role,
        // });
        req.user = {
          ...admin.toObject(),
          isAdmin: true,
          isAdminAccount: true, // TRUE only for the real Admin-model account
          id: admin._id,
        };
        return next();
      }

      // Handle guest users
      if (decoded.isGuest) {
        // Create a guest user object for consistency
        req.user = {
          _id: decoded.id,
          id: decoded.id,
          fullName: decoded.name,
          name: decoded.name, // ✅ Add name field for compatibility
          mobile: decoded.mobile,
          isGuest: true,
          isServiceProvider: false,
          status: "active",
        };
        return next();
      }

      // Get regular user from token
      // console.log("🔐 AUTH DEBUG - Looking up user:", decoded.id);
      const user = await User.findById(decoded.id);

      if (!user) {
        // console.log("🔐 AUTH DEBUG - User not found:", decoded.id);
        return next(new AppError("User not found", 404));
      }

      // console.log("🔐 AUTH DEBUG - User found:", {
      //   id: user._id,
      //   name: user.fullName,
      //   status: user.status,
      // });

      if (user.status === 'inactive') {
        // Deactivated by user — allow login but flag it so the app can show reactivation screen
        req.user = user;
        req.userDeactivated = true;
        return next();
      }

      if (user.isDeleted || user.status === "deleted") {
        return next(new AppError("This account has been deleted", 403));
      }
      if (user.status !== "active") {
        return next(new AppError("Your account has been suspended", 403));
      }

      // console.log("🔐 AUTH DEBUG - User authenticated successfully");
      req.user = user;
      next();
    } catch (err) {
      console.log("🔐 AUTH DEBUG - Token verification failed:", err.message);
      return next(new AppError("Not authorized to access this route", 401));
    }
  } catch (error) {
    next(error);
  }
};

// Grant access to specific roles
const authorize = (...roles) => {
  return (req, res, next) => {
    // For admin role check — ONLY the real Admin-model account (set by protect).
    // The previous email-substring check ("@admin") was a security hole.
          if (roles.includes("admin") && req.user?.isAdminAccount === true) {
      return next();
    }
    // For service provider check
    if (roles.includes("provider") && req.user?.isServiceProvider) {
      return next();
    }

    return next(
      new AppError(`User role is not authorized to access this route`, 403)
    );
  };
};

// Check if user is service provider
const isServiceProvider = async (req, res, next) => {
  if (!req.user?.isServiceProvider) {
    return next(
      new AppError("You must be a service provider to access this route", 403)
    );
  }
  next();
};

// Check if user has verified Aadhar
const isAadharVerified = async (req, res, next) => {
  if (!req.user?.isAadharVerified) {
    return next(new AppError("Aadhar verification required", 403));
  }
  next();
};

// Check if user is admin
// HARD RULE: there is exactly ONE admin — the Admin-model account that logs in
// via /admin-auth/login. A regular User can NEVER be an admin, even if a legacy
// `isAdmin` flag exists on their User document. We therefore require the
// `isAdminAccount` marker that `protect` sets ONLY for Admin-model logins.
const adminOnly = async (req, res, next) => {
  if (req.user?.isAdminAccount !== true) {
    console.log("🔧 ADMIN CHECK - Access denied: not the admin account");
    return next(new AppError("Admin access required", 403));
  }
  next();
};

// Guest-only authentication middleware
const guestAuth = async (req, res, next) => {
  try {
    let token;

    // Check for token in headers
    if (
      req.headers.authorization &&
      req.headers.authorization.startsWith("Bearer")
    ) {
      token = req.headers.authorization.split(" ")[1];
    }

    if (!token) {
      return next(new AppError("Not authorized to access this route", 401));
    }

    try {
      // Verify token
      const decoded = jwt.verify(token, process.env.JWT_SECRET);

      // Only allow guest users
      if (!decoded.isGuest) {
        return next(new AppError("Guest access required", 403));
      }

      // Get guest from database
      const { Guest } = require("../models");
      const guest = await Guest.findById(decoded.id);

      if (!guest) {
        return next(new AppError("Guest not found", 404));
      }

      if (guest.status === "deleted") {
        return next(new AppError("This account has been deleted", 403));
      }
      if (guest.status !== "active") {
        return next(new AppError("Your account has been suspended", 403));
      }

      // Update last active
      guest.lastActive = new Date();
      await guest.save();

      req.user = {
        ...guest.toObject(),
        id: guest._id,
        isGuest: true,
      };

      next();
    } catch (err) {
      return next(new AppError("Not authorized to access this route", 401));
    }
  } catch (error) {
    next(error);
  }
};

// Optional auth — sets req.user if token present, but doesn't block if missing
const optionalProtect = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith('Bearer ')) return next();
    const token = authHeader.split(' ')[1];
    if (!token) return next();
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      if (decoded.isGuest) {
        req.user = { _id: decoded.id, id: decoded.id, isGuest: true };
        return next();
      }
      const user = await User.findById(decoded.id);
      if (user && user.status === 'active') req.user = user;
    } catch (_) { /* invalid token — just skip */ }
    next();
  } catch (error) {
    next();
  }
};

module.exports = {
  protect,
  optionalProtect,
  authorize,
  isServiceProvider,
  isAadharVerified,
  adminOnly,
  adminProtect: adminOnly, // Alias for consistency
  guestAuth,
};
