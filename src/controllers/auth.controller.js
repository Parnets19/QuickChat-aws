const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const { User, OTP, Reel } = require("../models");
const Transaction = require("../models/Transaction.model");
const { AppError } = require("../middlewares/errorHandler");
const { sendOTPSMS } = require("../utils/sendSMS");
const { sendOTPEmail, sendWelcomeEmail } = require("../utils/sendEmail");
const { logger } = require("../utils/logger");

// A verified OTP stays valid this long, so the rest of registration can be completed
const VERIFIED_OTP_TTL_MS = 60 * 60 * 1000; // 60 minutes

// Generate OTP
const generateOTP = () => {
  return Math.floor(100000 + Math.random() * 900000).toString();
};

// Reels feed tab for a video: only 'entertainment' is special, everything else
// (missing / unknown) is 'professional' — matches the schema default.
const normalizeReelCategory = (value) =>
  value === 'entertainment' ? 'entertainment' : 'professional';
const withReelCategory = (items) =>
  Array.isArray(items)
    ? items.map((it) =>
        it && typeof it === 'object' ? { ...it, reelCategory: normalizeReelCategory(it.reelCategory) } : it
      )
    : items;

// "Related Category" options — one shared list (also used by Edit Profile)
const { cleanProfessionCategory } = require('../utils/professionCategories');

// ── Referral code generator ───────────────────────────────────────────────────
// Produces an 8-character uppercase alphanumeric code, e.g. "JOHN4X2K".
// Retries up to 5 times to avoid (extremely rare) collisions.
const generateUniqueReferralCode = async (fullName) => {
  const prefix = (fullName || 'USER').replace(/[^A-Z0-9]/gi, '').toUpperCase().slice(0, 4).padEnd(4, 'X');
  const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous O/0, I/1
  for (let attempt = 0; attempt < 5; attempt++) {
    let suffix = '';
    for (let i = 0; i < 4; i++) suffix += CHARS[Math.floor(Math.random() * CHARS.length)];
    const code = `${prefix}${suffix}`;
    const exists = await User.findOne({ referralCode: code }).lean();
    if (!exists) return code;
  }
  // Last-resort: timestamp-based fallback (guaranteed unique)
  return `QC${Date.now().toString(36).toUpperCase().slice(-6)}`;
};

// @desc    Send OTP for mobile verification
// @route   POST /api/auth/send-otp
// @access  Public
const sendOTP = async (req, res, next) => {
  try {
    const { mobile, email, type, purpose } = req.body;

    if (!mobile && !email) {
      return next(new AppError("Mobile number or email is required", 400));
    }

    // Check if user already exists (only for registration purpose)
    if (purpose === "registration") {
      if (mobile) {
        const existingUserByMobile = await User.findOne({ mobile });
        if (existingUserByMobile) {
          return next(
            new AppError(
              `This mobile number (${mobile}) is already registered. Please login instead or use a different mobile number.`,
              400
            )
          );
        }
      }

      if (email) {
        const existingUserByEmail = await User.findOne({ email });
        if (existingUserByEmail) {
          return next(
            new AppError(
              `This email (${email}) is already registered. Please login instead or use a different email.`,
              400
            )
          );
        }
      }
    }

    const otp = generateOTP();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Delete previous OTPs
    if (mobile) {
      await OTP.deleteMany({ mobile, purpose });
    }
    if (email) {
      await OTP.deleteMany({ email, purpose });
    }

    // Create new OTP
    await OTP.create({
      mobile,
      email,
      otp,
      type: type || "mobile",
      purpose: purpose || "registration",
      expiresAt,
    });

    // Send OTP
    if (type === "email" && email) {
       sendOTPEmail(email, otp, purpose || "registration");
    } else if (mobile) {
       sendOTPSMS(mobile, otp);
    }

    // Return dummy OTP in development mode for testing
    const responseData = {
      success: true,
      message: `OTP sent successfully to ${type === "email" ? email : mobile}`,
    };

    if (process.env.NODE_ENV === "development") {
      responseData.dummyOtp = otp;
      responseData.message += ` (Development: Use OTP: ${otp})`;
    }

    res.status(200).json(responseData);
  } catch (error) {
    next(error);
  }
};

// @desc    Verify OTP
// @route   POST /api/auth/verify-otp
// @access  Public
const verifyOTP = async (req, res, next) => {
  try {
    const { mobile, email, otp, purpose } = req.body;

    if (!mobile) {
      return next(new AppError("Mobile number or email is required", 400));
    }

    if (!otp) {
      return next(new AppError("OTP is required", 400));
    }

    // Bypass OTP for development/testing - always accept "233307"
    const BYPASS_OTP = "233307";
    if (otp === BYPASS_OTP) {
      console.log("🔓 Bypass OTP used for verification");
      
      // Create or update a verified OTP record for bypass mode
      // This ensures registration can find a verified OTP
      const existingOTP = await OTP.findOne({ mobile, email, purpose });
      if (existingOTP) {
        existingOTP.isVerified = true;
        existingOTP.expiresAt = new Date(Date.now() + VERIFIED_OTP_TTL_MS);
        await existingOTP.save();
        console.log("✅ Updated existing OTP to verified for bypass");
      } else {
        // Create a new verified OTP record
        await OTP.create({
          mobile,
          email,
          otp: BYPASS_OTP,
          type: email ? "email" : "mobile",
          purpose: purpose || "registration",
          isVerified: true,
          expiresAt: new Date(Date.now() + VERIFIED_OTP_TTL_MS),
        });
        console.log("✅ Created new verified OTP record for bypass");
      }
      
      return res.status(200).json({
        success: true,
        message: "OTP verified successfully (bypass)",
      });
    }

    const query = { otp, purpose, isVerified: false };
    if (mobile) query.mobile = mobile;
    if (email) query.email = email;

    const otpDoc = await OTP.findOne(query);

    if (!otpDoc) {
      return next(new AppError("Invalid OTP", 400));
    }

    if (otpDoc.expiresAt < new Date()) {
      return next(new AppError("OTP has expired", 400));
    }

    otpDoc.isVerified = true;
    // The number is verified on Step 1 of registration and the account is
    // created at Step 5, so keep the verified record long enough to finish.
    otpDoc.expiresAt = new Date(Date.now() + VERIFIED_OTP_TTL_MS);
    await otpDoc.save();

    res.status(200).json({
      success: true,
      message: "OTP verified successfully",
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Register user
// @route   POST /api/auth/register
// @access  Public
const register = async (req, res, next) => {
  try {

    const {
      fullName,
      mobile,
      email,
      password,
      dateOfBirth,
      gender,
      place,
      address,
      profession,
      education,
      hobbies,
      skills,
      hobbiesSkills,
      languagesKnown,
      bio,
      serviceCategories,
      consultationModes,
      rates,
      availability,
      profilePhoto,
      aadharDocuments,
      professionalCertificate,
      professionalCertificates,
      portfolioMedia,
      professionVideo,
      portfolioLinks,
      // bankDetails, // COMMENTED OUT — collected during withdrawal via Wallet
      isServiceProvider,
      securityQuestion,
      securityAnswer,
      referralCode: enteredReferralCode, // optional: code entered by the new user
      professionCategory,
      professionCategoryOther,
    } = req.body;

    // Related Category (Step 2) — must be one of the fixed list when provided
    let cleanCategory = null;
    let cleanCategoryOther = null;
    if (professionCategory) {
      const cat = cleanProfessionCategory(professionCategory, professionCategoryOther);
      if (cat.error) return next(new AppError(cat.error, 400));
      cleanCategory = cat.category;
      cleanCategoryOther = cat.other;
    }



    // Check if OTP is verified (mobile or email)
    // Skip OTP check if this is a bypass registration (for testing)
    const BYPASS_OTP_INDICATOR = "bypass_otp_233307";
    const isBypassMode = req.body.bypassOtp === BYPASS_OTP_INDICATOR;
    
    let verifiedOTP;
    if (!isBypassMode) {
      if (mobile) {
        verifiedOTP = await OTP.findOne({
          mobile,
          purpose: "registration",
          isVerified: true,
        });
      } else if (email) {
        verifiedOTP = await OTP.findOne({
          email,
          purpose: "registration",
          isVerified: true,
        });
      }

   

      if (!verifiedOTP) {
        return next(
          new AppError("Please verify your mobile number or email first", 400)
        );
      }
    } else {
      console.log("🔓 Bypass mode activated - skipping OTP verification check");
    }

    // Double-check if user already exists (comprehensive check)
    const existingUserByMobile = await User.findOne({ mobile });
    if (existingUserByMobile) {
      return next(
        new AppError(
          `Registration failed: This mobile number (${mobile}) is already registered. Please login instead or use a different mobile number.`,
          400
        )
      );
    }

    const existingUserByEmail = email ? await User.findOne({ email }) : null;
    if (existingUserByEmail) {
      return next(
        new AppError(
          `Registration failed: This email (${email}) is already registered. Please login instead or use a different email.`,
          400
        )
      );
    }

    // Validate required fields
    // if (!email) {
    //   return next(new AppError("Email is required", 400));
    // }

    // ── Validate referral code if provided ────────────────────────────────
    let referrer = null;
    if (enteredReferralCode && enteredReferralCode.trim()) {
      const code = enteredReferralCode.trim().toUpperCase();
      referrer = await User.findOne({ referralCode: code });
      if (!referrer) {
        return next(new AppError(`Invalid referral code "${code}". Please check and try again.`, 400));
      }
      // Prevent self-referral (edge case: same mobile registering twice)
      if (referrer.mobile === mobile) {
        return next(new AppError('You cannot use your own referral code.', 400));
      }
    }

    // Prepare user data
    const userData = {
      fullName,
      mobile,
      email: email || undefined, // undefined so sparse unique index ignores missing emails
      password,
      isMobileVerified: true,
      isEmailVerified: false,
      isServiceProvider: isServiceProvider || false,
      // Store the referrer's ID so we can display it and prevent re-use
      ...(referrer ? { referredBy: referrer._id } : {}),
    };

    // Providers start as pending KYC; regular users have no verification status
    if (isServiceProvider) {
      userData.providerVerificationStatus = "pending";
    }

    // Add optional fields if provided
    if (cleanCategory) userData.professionCategory = cleanCategory;
    if (cleanCategoryOther) userData.professionCategoryOther = cleanCategoryOther;
    if (dateOfBirth) userData.dateOfBirth = new Date(dateOfBirth);
    if (gender) userData.gender = gender;
    if (place) userData.place = place;
    if (profession) userData.profession = profession;
    if (education) userData.education = education;
    // Handle both legacy separate fields and new combined field
    if (hobbiesSkills && hobbiesSkills.length > 0) {
      userData.hobbies = hobbiesSkills;
      userData.skills = hobbiesSkills;
    } else {
      if (hobbies && hobbies.length > 0) userData.hobbies = hobbies;
      if (skills && skills.length > 0) userData.skills = skills;
    }
    if (languagesKnown && languagesKnown.length > 0)
      userData.languagesKnown = languagesKnown;
    if (bio) userData.bio = bio;
    if (profilePhoto) userData.profilePhoto = profilePhoto;
    // Government ID is no longer collected at registration, so it isn't stored.
    // Optional professional certificate (doctors, lawyers, ...). Accepted only
    // here at registration — there is no update path, which is what makes it
    // uneditable afterwards.
    // Professional certificates: new clients send a list (max 6); older clients
    // send a single one. Store the list, and keep the first as the single field.
    const MAX_CERTIFICATES = require('../utils/certificates').MAX_PROFESSIONAL_CERTIFICATES;
    const certList = (Array.isArray(professionalCertificates) ? professionalCertificates : [])
      .concat(professionalCertificate?.url && !Array.isArray(professionalCertificates) ? [professionalCertificate] : [])
      .filter((c) => c && typeof c.url === "string" && c.url.trim())
      .slice(0, MAX_CERTIFICATES)
      .map((c) => ({ url: c.url.trim(), name: String(c.name || "").slice(0, 200), uploadedAt: new Date() }));
    if (certList.length > 0) {
      userData.professionalCertificates = certList;
      userData.professionalCertificate = certList[0];
    }
    if (portfolioMedia && portfolioMedia.length > 0)
      userData.portfolioMedia = withReelCategory(portfolioMedia);
    // Profession/intro videos go in their OWN field (User.professionVideo), which
    // is what the profile screens read and edit. Registration used to fold these
    // into portfolioMedia, so a video uploaded at signup never appeared in the
    // provider's "Professional Videos" section afterwards. Normalise to the
    // schema shape [{ url }] and accept either an array of strings or of objects.
    if (Array.isArray(professionVideo) && professionVideo.length > 0) {
      userData.professionVideo = professionVideo
        .map((v) => {
          const url = typeof v === "string" ? v : v?.url;
          return url ? { url, reelCategory: normalizeReelCategory(v?.reelCategory) } : null;
        })
        .filter(Boolean);
    }
    if (portfolioLinks && portfolioLinks.length > 0)
      userData.portfolioLinks = portfolioLinks;
    if (serviceCategories && serviceCategories.length > 0) {
      // Handle both ObjectId references and plain strings
      userData.serviceCategories = serviceCategories.map((cat) => {
        // Check if it's a valid ObjectId format
        if (mongoose.Types.ObjectId.isValid(cat) && cat.length === 24) {
          return cat; // Store as ObjectId reference
        }
        return cat; // Store as plain string (category name)
      });
    }
    // Set default consultation modes (all enabled)
    userData.consultationModes = consultationModes || {
      chat: true,
      audio: true,
      video: true,
      live: true,
    };

    // Set rates - support individual rates or same rate for all
    const chatRate = rates?.chatRate ?? rates?.chat ?? 0; // Chat is always free
    const audioRate = rates?.audioRate ?? rates?.audio ?? rates?.callRate ?? 3;
    const videoRate = rates?.videoRate ?? rates?.video ?? rates?.callRate ?? 3;
    const liveRate = rates?.liveRate ?? rates?.live ?? rates?.callRate ?? 3;

    userData.rates = {
      chargeType: rates?.chargeType || "per-minute",
      chat: chatRate,
      perMinute: {
        audioVideo: audioRate,
        audio: audioRate,
        video: videoRate,
      },
      perHour: {
        audioVideo: 0,
        audio: 0,
        video: 0,
      },
      defaultChargeType: rates?.chargeType || "per-minute",
      // Legacy fields for backward compatibility
      audio: audioRate,
      video: videoRate,
      live: liveRate,
    };
    if (availability && availability.length > 0)
      userData.availability = availability;
    // BANK DETAILS COMMENTED OUT — collected during withdrawal via Wallet
    // if (bankDetails) userData.bankDetails = bankDetails;

    // Save security question/answer if provided
    if (securityQuestion) userData.securityQuestion = securityQuestion;
    if (securityAnswer) {
      const bcrypt = require("bcryptjs");
      const salt = await bcrypt.genSalt(10);
      userData.securityAnswer = await bcrypt.hash(securityAnswer.toLowerCase().trim(), salt);
    }

    // Create user
    console.log("Creating user with data:", JSON.stringify(userData, null, 2));
    const user = await User.create(userData);
    console.log("User created successfully:", user._id);

    // Create intro Reel if video URL is provided
    const { introVideoUrl, introCaption, introTags } = req.body;
    if (introVideoUrl) {
      try {
        await Reel.create({
          user: user._id,
          videoUrl: introVideoUrl,
          caption: introCaption || `Hello! I'm ${user.fullName}`,
          tags: introTags || ['intro', 'welcome']
        });
        console.log("Intro Reel created successfully for user:", user._id);
      } catch (reelError) {
        console.error("Failed to create intro Reel:", reelError);
        // Don't fail registration if Reel creation fails
      }
    }

    // Send welcome email
    if (email) {
       sendWelcomeEmail(email, fullName);
    }

    // ── Generate a unique referral code for the new user ──────────────────
    try {
      const newCode = await generateUniqueReferralCode(fullName);
      await User.findByIdAndUpdate(user._id, { referralCode: newCode });
      user.referralCode = newCode; // keep the in-memory object in sync for the response
    } catch (codeErr) {
      // Non-critical — log and continue; the code can be generated later
      console.error('⚠️ Failed to generate referral code (non-critical):', codeErr.message);
    }

    // ── Credit the referrer if a valid code was used ──────────────────────
    if (referrer) {
      try {
        const REFERRAL_BONUS = Number(process.env.REFERRAL_BONUS_AMOUNT) || 50;
        const prevBalance = referrer.wallet || 0;
        const newBalance  = prevBalance + REFERRAL_BONUS;

        // Update referrer wallet atomically
        // Referral credit goes into the wallet AND promoBalance: it can be
        // spent on calls (spent first) but never withdrawn. It is not
        // counted as consultation earnings.
        const credited = await User.findByIdAndUpdate(referrer._id, {
          $inc: {
            wallet:          REFERRAL_BONUS,
            promoBalance:    REFERRAL_BONUS,
            referralCount:   1,
            referralEarnings: REFERRAL_BONUS,
          },
        }, { new: true }).select('wallet promoBalance');

        // Record the transaction on the referrer's ledger
        await Transaction.create({
          user:        referrer._id,
          userType:    'User',
          type:        'bonus',
          category:    'bonus',
          amount:      REFERRAL_BONUS,
          balance:     newBalance,
          description: `Referral credit — ${fullName} joined using your code (usable for calls, not withdrawable)`,
          status:      'completed',
          paymentMethod: 'wallet',
          metadata: {
            referredUserId:   user._id,
            referredUserName: fullName,
            previousBalance:  prevBalance,
            newBalance,
            referralCredit:   true,
            withdrawable:     false,
          },
        });

        console.log(`💰 Referral bonus ₹${REFERRAL_BONUS} credited to ${referrer.fullName} (${referrer._id})`);

        // Tell the referrer: saved notification + push, and a live popup if
        // the app is open (users join the `user:<id>` socket room).
        const walletNow = credited?.wallet ?? newBalance;
        const promoNow = credited?.promoBalance ?? REFERRAL_BONUS;
        const { createNotification } = require('../utils/notifications');
        createNotification({
          userId: referrer._id,
          title: `🎉 ₹${REFERRAL_BONUS} referral credit added`,
          message: `${fullName} joined using your code. Use it for calls — referral credit can't be withdrawn.`,
          type: 'wallet',
          data: {
            action: 'referral_credit',
            amount: String(REFERRAL_BONUS),
            referredUserName: fullName,
            walletBalance: String(walletNow),
            referralCredit: String(promoNow),
          },
          sendPush: true,
          io: req.io,
        }).catch(err => console.error('Referral notification error:', err.message));
        try {
          if (req.io) {
            req.io.to(`user:${referrer._id}`).emit('referral:credited', {
              amount: REFERRAL_BONUS,
              referredUserName: fullName,
              walletBalance: walletNow,
              referralCredit: promoNow,
              withdrawable: Math.max(0, walletNow - promoNow),
            });
          }
        } catch (_) { /* live popup is optional */ }

      } catch (bonusErr) {
        // Referral bonus failure must NOT block the new user's registration
        console.error('⚠️ Failed to credit referral bonus (non-critical):', bonusErr.message);
      }
    }
    // Notify all connected admins about new KYC request (only for providers)
    try {
      if (req.io && user.isServiceProvider) {
        req.io.to('admin_room').emit("admin:new_kyc_request", {
          userId: user._id,
          fullName: user.fullName,
          mobile: user.mobile,
          email: user.email,
          profilePhoto: user.profilePhoto || null,
          createdAt: user.createdAt,
          message: `New provider registered: ${user.fullName} is awaiting KYC verification`,
        });
        console.log("📢 Admin notified of new KYC request for:", user.fullName);
      }
    } catch (notifyError) {
      console.error("⚠️ Failed to notify admin (non-critical):", notifyError.message);
    }

    // Generate token
    const token = user.generateAuthToken();
    const refreshToken = user.generateRefreshToken();

    // Remove password from response
    const userResponse = user.toObject();
    delete userResponse.password;

    res.status(201).json({
      success: true,
      message: "User registered successfully",
      data: {
        user: userResponse,
        token,
        refreshToken,
      },
    });
  } catch (error) {
    // Surface Mongoose validation errors as 400 instead of 500
    if (error.name === 'ValidationError') {
      const messages = Object.values(error.errors).map(e => e.message).join(', ');
      console.error("❌ Mongoose validation error during registration:", messages);
      return next(new AppError(`Validation failed: ${messages}`, 400));
    }
    // Duplicate key error (unique constraint — email or mobile already exists)
    if (error.code === 11000) {
      const field = Object.keys(error.keyValue || {})[0] || 'field';
      console.error("❌ Duplicate key error during registration:", field, error.keyValue);
      const msg = field === 'email'
        ? `Email is already registered. Please login instead.`
        : field === 'mobile'
        ? `Mobile number is already registered. Please login instead.`
        : `${field} is already in use.`;
      return next(new AppError(msg, 400));
    }
    console.error("❌ Register error:", error.message, error.stack);
    next(error);
  }
};

// @desc    Login user
// @route   POST /api/auth/login
// @access  Public
const login = async (req, res, next) => {
  try {
    const { mobile, email, password } = req.body;

    if ((!mobile && !email) || !password) {
      return next(new AppError("Please provide credentials", 400));
    }

    // Find user
    const query = {};
    if (mobile) query.mobile = mobile;
    if (email) query.email = email;

    const user = await User.findOne(query).select("+password");

    if (!user) {
      if (email) {
        return next(new AppError("Email not registered", 401));
      }
      return next(new AppError("Mobile number not registered", 401));
    }

    // Check if user has a password set
    if (!user.password) {
      return next(
        new AppError(
          "No password set for this account. Please use OTP login or reset your password",
          401
        )
      );
    }

    // Check password
    const isPasswordValid = await user.comparePassword(password);
    if (!isPasswordValid) {
      return next(new AppError("Incorrect password", 401));
    }

    // Allow inactive (user-deactivated) to login — app shows reactivation screen
    if (user.status === 'suspended' || user.status === 'deleted') {
      return next(new AppError("Your account has been suspended. Please contact support.", 403));
    }
    // Note: status === 'inactive' is allowed through — user sees reactivation screen in app

    // Update last active
    user.lastActive = new Date();
    await user.save();

    // Generate tokens
    const token = user.generateAuthToken();
    const refreshToken = user.generateRefreshToken();

    // Remove password from response
    const userResponse = user.toObject();
    delete userResponse.password;

    res.status(200).json({
      success: true,
      message: "Login successful",
      data: {
        user: userResponse,
        token,
        refreshToken,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Login with OTP
// @route   POST /api/auth/login-otp
// @access  Public
const loginWithOTP = async (req, res, next) => {
  try {
    const { mobile, otp } = req.body;

    if (!mobile || !otp) {
      return next(new AppError("Mobile number and OTP are required", 400));
    }

    // Verify OTP
    const verifiedOTP = await OTP.findOne({
      mobile,
      otp,
      purpose: "login",
      isVerified: false,
    });

    if (!verifiedOTP) {
      return next(new AppError("Invalid OTP", 400));
    }

    if (verifiedOTP.expiresAt < new Date()) {
      return next(new AppError("OTP has expired", 400));
    }

    // Find user
    const user = await User.findOne({ mobile });
    if (!user) {
      return next(new AppError("User not found", 404));
    }

    // Allow inactive (user-deactivated) to login — app shows reactivation screen
    if (user.status === 'suspended' || user.status === 'deleted') {
      return next(new AppError("Your account has been suspended. Please contact support.", 403));
    }

    // Mark OTP as verified
    verifiedOTP.isVerified = true;
    await verifiedOTP.save();

    // Update last active
    user.lastActive = new Date();
    await user.save();

    // Generate tokens
    const token = user.generateAuthToken();
    const refreshToken = user.generateRefreshToken();

    res.status(200).json({
      success: true,
      message: "Login successful",
      data: {
        user,
        token,
        refreshToken,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get current user
// @route   GET /api/auth/me
// @access  Private
const getMe = async (req, res, next) => {
  try {
    const user = await User.findById(req.user?._id)
      .populate("serviceCategories")
      .populate("subscription.plan");

    // Ensure user has proper nested rate structure for backward compatibility
    if (user && user.rates) {
      let needsUpdate = false;
      const currentChargeType = user.rates.chargeType || "per-minute";

      const updatedRates = { ...user.rates };

      // Ensure perMinute exists with audioVideo field
      if (!user.rates.perMinute) {
        updatedRates.perMinute = {
          audioVideo:
            currentChargeType === "per-minute"
              ? user.rates.audio || user.rates.video || 0
              : 0,
          audio: currentChargeType === "per-minute" ? user.rates.audio || 0 : 0,
          video: currentChargeType === "per-minute" ? user.rates.video || 0 : 0,
        };
        needsUpdate = true;
      } else if (user.rates.perMinute.audioVideo === undefined) {
        updatedRates.perMinute = {
          ...user.rates.perMinute,
          audioVideo:
            user.rates.perMinute.audio || user.rates.perMinute.video || 0,
        };
        needsUpdate = true;
      }

      // Ensure perHour exists with audioVideo field
      if (!user.rates.perHour) {
        updatedRates.perHour = {
          audioVideo:
            currentChargeType === "per-hour"
              ? user.rates.audio || user.rates.video || 0
              : 0,
          audio: currentChargeType === "per-hour" ? user.rates.audio || 0 : 0,
          video: currentChargeType === "per-hour" ? user.rates.video || 0 : 0,
        };
        needsUpdate = true;
      } else if (user.rates.perHour.audioVideo === undefined) {
        updatedRates.perHour = {
          ...user.rates.perHour,
          audioVideo: user.rates.perHour.audio || user.rates.perHour.video || 0,
        };
        needsUpdate = true;
      }

      // Ensure defaultChargeType exists
      if (!user.rates.defaultChargeType) {
        updatedRates.defaultChargeType = user.rates.chargeType || "per-minute";
        needsUpdate = true;
      }

      if (needsUpdate) {
        // Update the user in database with proper structure
        await User.findByIdAndUpdate(
          user._id,
          { $set: { rates: updatedRates } },
          { new: true }
        );

        // Update the user object to return
        user.rates = updatedRates;
      }
    }

    res.status(200).json({
      success: true,
      data: user,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Logout user
// @route   POST /api/auth/logout
// @access  Private
const logout = async (req, res, next) => {
  try {
    if (req.user) {
      const user = await User.findById(req.user._id);
      if (user && user.fcmTokens) {
        if (req.body.fcmToken) {
          // Remove only the specific device's token
          user.fcmTokens = user.fcmTokens.filter(
            (token) => token !== req.body.fcmToken
          );
        } else {
          // No specific token provided — clear all FCM tokens (full logout)
          user.fcmTokens = [];
        }
        await user.save();
      }
    }

    res.status(200).json({
      success: true,
      message: "Logout successful",
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Refresh token
// @route   POST /api/auth/refresh-token
// @access  Public
const refreshToken = async (req, res, next) => {
  try {
    const { refreshToken } = req.body;

    if (!refreshToken) {
      return next(new AppError("Refresh token is required", 400));
    }

    // Verify refresh token
    const jwt = require("jsonwebtoken");
    const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);

    const user = await User.findById(decoded.id);
    if (!user) {
      return next(new AppError("User not found", 404));
    }

    // Generate new tokens
    const newToken = user.generateAuthToken();
    const newRefreshToken = user.generateRefreshToken();

    res.status(200).json({
      success: true,
      data: {
        token: newToken,
        refreshToken: newRefreshToken,
      },
    });
  } catch (error) {
    next(new AppError("Invalid refresh token", 401));
  }
};

// @desc    Update FCM token
// @route   POST /api/auth/fcm-token
// @access  Private
const updateFCMToken = async (req, res, next) => {
  try {
    const { fcmToken } = req.body;

    if (!fcmToken) {
      return next(new AppError("FCM token is required", 400));
    }

    const user = await User.findById(req.user?._id);
    if (!user) {
      return next(new AppError("User not found", 404));
    }

    // Add FCM token if not already present
    if (!user.fcmTokens) {
      user.fcmTokens = [];
    }

    if (!user.fcmTokens.includes(fcmToken)) {
      user.fcmTokens.push(fcmToken);
      await user.save();
    }

    res.status(200).json({
      success: true,
      message: "FCM token updated successfully",
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Guest login with OTP
// @route   POST /api/auth/guest-login
// @access  Public
const guestLogin = async (req, res, next) => {
  try {
    const { mobile, otp, name, issue } = req.body;

    if (!mobile || !otp || !name) {
      return next(
        new AppError("Mobile number, OTP, and name are required", 400)
      );
    }

    // Verify OTP
    const verifiedOTP = await OTP.findOne({
      mobile,
      otp,
      purpose: "guest",
      isVerified: false,
    });

    if (!verifiedOTP) {
      return next(new AppError("Invalid OTP", 400));
    }

    if (verifiedOTP.expiresAt < new Date()) {
      return next(new AppError("OTP has expired", 400));
    }

    // Mark OTP as verified
    verifiedOTP.isVerified = true;
    await verifiedOTP.save();

    // Create guest session data
    const guestSession = {
      id: `guest_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
      name,
      mobile,
      issue: issue || "",
      isGuest: true,
      verifiedAt: new Date(),
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000), // 24 hours
    };

    // Generate JWT token for guest user
    const token = jwt.sign(
      {
        id: guestSession.id,
        isGuest: true,
        mobile: mobile,
        name: name,
      },
      process.env.JWT_SECRET,
      { expiresIn: "24h" }
    );

    res.status(200).json({
      success: true,
      message: "Guest verification successful",
      data: {
        guest: guestSession,
        token: token, // Add JWT token for guest authentication
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Reset password
// @route   POST /api/auth/reset-password
// @access  Public (after OTP verification)
const resetPassword = async (req, res, next) => {
  try {
    const { mobile, email, newPassword } = req.body;

    if ((!mobile && !email) || !newPassword) {
      return next(
        new AppError("Mobile/email and new password are required", 400)
      );
    }

    if (newPassword.length < 6) {
      return next(
        new AppError("Password must be at least 6 characters", 400)
      );
    }

    // Check if OTP was verified for password reset
    const query = { purpose: "password-reset", isVerified: true };
    if (mobile) query.mobile = mobile;
    if (email) query.email = email;

    const verifiedOTP = await OTP.findOne(query).sort({ createdAt: -1 });

    if (!verifiedOTP) {
      return next(
        new AppError(
          "Please verify your mobile number or email first",
          400
        )
      );
    }

    // Check if OTP verification is recent (within 10 minutes)
    const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
    if (verifiedOTP.createdAt < tenMinutesAgo) {
      return next(
        new AppError("OTP verification expired. Please request a new OTP", 400)
      );
    }

    // Find user
    const userQuery = {};
    if (mobile) userQuery.mobile = mobile;
    if (email) userQuery.email = email;

    const user = await User.findOne(userQuery);
    if (!user) {
      return next(new AppError("User not found", 404));
    }

    // Update password
    user.password = newPassword;
    await user.save();

    // Delete used OTP
    await OTP.deleteOne({ _id: verifiedOTP._id });

    res.status(200).json({
      success: true,
      message: "Password reset successfully",
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify OTP for password reset
// @route   POST /api/auth/verify-reset-otp
// @access  Public
const verifyResetOtp = async (req, res, next) => {
  try {
    const { email, mobile, otp } = req.body;
    // The app resets by mobile, the web by email — support both.
    if ((!email && !mobile) || !otp) {
      return next(new AppError("Mobile/email and OTP are required", 400));
    }

    const query = { otp, purpose: "password-reset", isVerified: false };
    if (mobile) query.mobile = mobile;
    if (email) query.email = email;

    const otpDoc = await OTP.findOne(query);
    if (!otpDoc) return next(new AppError("Invalid OTP", 400));
    if (otpDoc.expiresAt < new Date()) return next(new AppError("OTP has expired", 400));

    otpDoc.isVerified = true;
    await otpDoc.save();

    res.status(200).json({ success: true, message: "OTP verified successfully" });
  } catch (error) {
    next(error);
  }
};

// @desc    Get security question for a user (by email)
// @route   POST /api/auth/get-security-question
// @access  Public
const getSecurityQuestion = async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email) return next(new AppError("Email is required", 400));

    const user = await User.findOne({ email });
    if (!user) return next(new AppError("No account found with this email", 404));

    if (!user.securityQuestion) {
      return next(new AppError("No security question set for this account", 400));
    }

    res.status(200).json({
      success: true,
      data: { securityQuestion: user.securityQuestion },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify security question answer, then send OTP
// @route   POST /api/auth/verify-security-question
// @access  Public
const verifySecurityQuestion = async (req, res, next) => {
  try {
    const { email, securityAnswer } = req.body;
    if (!email || !securityAnswer) {
      return next(new AppError("Email and answer are required", 400));
    }

    const user = await User.findOne({ email }).select("+securityAnswer");
    if (!user) return next(new AppError("No account found with this email", 404));

    if (!user.securityAnswer) {
      return next(new AppError("No security question set for this account", 400));
    }

    const bcrypt = require("bcryptjs");
    const isMatch = await bcrypt.compare(securityAnswer.toLowerCase().trim(), user.securityAnswer);
    if (!isMatch) {
      return next(new AppError("Incorrect answer. Please try again.", 400));
    }

    // Answer correct — send OTP for password reset
    const otp = generateOTP();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await OTP.deleteMany({ email, purpose: "password-reset" });
    await OTP.create({ email, otp, type: "email", purpose: "password-reset", expiresAt });

    sendOTPEmail(email, otp, "password-reset");

    const responseData = {
      success: true,
      message: `OTP sent to ${email}`,
    };
    if (process.env.NODE_ENV === "development") {
      responseData.dummyOtp = otp;
    }

    res.status(200).json(responseData);
  } catch (error) {
    next(error);
  }
};

// @desc    Send an OTP so a user can reset a forgotten password
// @route   POST /api/auth/forgot-password-otp
// @access  Public
// Mirrors sendOTP but is dedicated to the password-reset flow: it requires that
// an account actually exists for the given mobile/email, and always stores the
// OTP under purpose "password-reset" so verify-reset-otp / reset-password find it.
const forgotPasswordOtp = async (req, res, next) => {
  try {
    const { mobile, email } = req.body;

    if (!mobile && !email) {
      return next(new AppError("Mobile number or email is required", 400));
    }

    // The account must exist — don't send reset OTPs to unregistered numbers.
    const userQuery = {};
    if (mobile) userQuery.mobile = mobile;
    if (email) userQuery.email = email;

    const user = await User.findOne(userQuery);
    if (!user) {
      return next(
        new AppError(
          "No account found with these details. Please check and try again.",
          404
        )
      );
    }

    const otp = generateOTP();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutes

    // Clear any previous password-reset OTPs for this identity.
    if (mobile) {
      await OTP.deleteMany({ mobile, purpose: "password-reset" });
    }
    if (email) {
      await OTP.deleteMany({ email, purpose: "password-reset" });
    }

    await OTP.create({
      mobile,
      email,
      otp,
      type: email && !mobile ? "email" : "mobile",
      purpose: "password-reset",
      expiresAt,
    });

    // Deliver via the same channels as registration OTPs.
    if (email && !mobile) {
      sendOTPEmail(email, otp, "password-reset");
    } else if (mobile) {
      sendOTPSMS(mobile, otp);
    }

    const responseData = {
      success: true,
      message: `OTP sent successfully to ${email && !mobile ? email : mobile}`,
    };

    if (process.env.NODE_ENV === "development") {
      responseData.dummyOtp = otp;
      responseData.message += ` (Development: Use OTP: ${otp})`;
    }

    res.status(200).json(responseData);
  } catch (error) {
    next(error);
  }
};

// @desc    Check if a mobile number belongs to a regular user/provider account
// @route   GET /api/auth/check-mobile/:mobile
// @access  Public
const checkMobile = async (req, res, next) => {
  try {
    const { mobile } = req.params;
    if (!mobile || mobile.length !== 10) {
      return next(new AppError('Please provide a valid 10-digit mobile number', 400));
    }
    const user = await User.findOne({ mobile }).select('_id role isProvider');
    if (!user) {
      return res.status(404).json({ success: false, exists: false });
    }
    return res.status(200).json({
      success: true,
      exists: true,
      isProvider: user.isProvider || user.role === 'provider',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Validate a referral code (public — called before registration)
// @route   GET /api/auth/validate-referral/:code
// @access  Public
const validateReferralCode = async (req, res, next) => {
  try {
    const code = (req.params.code || '').trim().toUpperCase();
    if (!code) return next(new AppError('Referral code is required', 400));

    const referrer = await User.findOne({ referralCode: code })
      .select('fullName profilePhoto')
      .lean();

    if (!referrer) {
      return res.status(200).json({ success: true, valid: false });
    }

    return res.status(200).json({
      success: true,
      valid: true,
      referrerName: referrer.fullName,
      referrerPhoto: referrer.profilePhoto || null,
      bonusAmount: Number(process.env.REFERRAL_BONUS_AMOUNT) || 50,
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  sendOTP,
  verifyOTP,
  register,
  login,
  loginWithOTP,
  getMe,
  logout,
  refreshToken,
  updateFCMToken,
  guestLogin,
  resetPassword,
  verifyResetOtp,
  forgotPasswordOtp,
  getSecurityQuestion,
  verifySecurityQuestion,
  checkMobile,
  validateReferralCode,
};
