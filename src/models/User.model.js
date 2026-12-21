const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");

const UserSchema = new mongoose.Schema(
  {
    fullName: {
      type: String,
      required: [true, "Full name is required"],
      trim: true,
    },
    email: {
      type: String,
      trim: true,
      lowercase: true,
      unique: true,
      sparse: true,
    },
    mobile: {
      type: String,
      required: [true, "Mobile number is required"],
      unique: true,
    },
    password: {
      type: String,
      minlength: 6,
      select: false,
    },
    dateOfBirth: Date,
    gender: {
      type: String,
      enum: ["male", "female", "other"],
    },
    place: {
      village: String,
      town: String,
      city: String,
      state: String,
      country: String,
      coordinates: {
        lat: { type: Number, default: null },
        lng: { type: Number, default: null },
      },
    },
    profession: String,
    education: String,
    hobbies: [String],
    skills: [String],
    languagesKnown: [String],
    bio: {
      type: String,
      maxlength: 2000,
    },
    aadharNumber: {
      type: String,
      sparse: true,
    },
    aadharDocuments: {
      front: String,
      back: String,
    },
    // OPTIONAL professional certificate for licensed providers (doctors, lawyers,
    // chartered accountants, etc). Write-once: it is captured at registration (or
    // via a one-time authenticated upload) and is deliberately absent from the
    // updateProfile / updateProviderSettings whitelists, so it can never be
    // edited from the app or web once set. Only an admin can clear it.
    professionalCertificate: {
      url: String,
      name: String,
      uploadedAt: Date,
    },
    // Up to 6 professional certificates. professionalCertificate keeps the
    // first one so older screens still show it. Certificates can't be edited or
    // deleted by the provider; they can only be added (up to the limit).
    //   status unset → uploaded at registration, reviewed with the account KYC
    //   status 'pending' / 'verified' / 'rejected' → added later from the app,
    //   reviewed on its own by an admin (the provider stays live meanwhile)
    professionalCertificates: {
      type: [
        {
          url: String,
          name: String,
          uploadedAt: Date,
          status: { type: String, enum: ['pending', 'verified', 'rejected'] },
          reviewedAt: Date,
          reviewNote: String,
        },
      ],
      default: undefined,
    },
    // True while at least one added certificate waits for admin review.
    // Puts the provider in the admin "Pending KYC" list.
    certificateReviewPending: { type: Boolean, default: false, index: true },
    profilePhoto: String,
    portfolioMedia: [
      {
        type: {
          type: String,
          enum: ["image", "video"],
        },
        url: String,
        reelCategory: {
          type: String,
          enum: ['professional', 'entertainment'],
          default: 'professional',
        }, // which Reels feed tab this video appears in
        hidden: { type: Boolean, default: false }, // admin-hidden from reels feed
        likes: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        comments: [
          {
            user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            text: String,
            createdAt: { type: Date, default: Date.now }
          }
        ],
        views: { type: Number, default: 0 },
        shares: { type: Number, default: 0 },
        createdAt: { type: Date, default: Date.now }
      },
    ],
    professionVideo: [
      {
        url: String,
        reelCategory: {
          type: String,
          enum: ['professional', 'entertainment'],
          default: 'professional',
        }, // which Reels feed tab this video appears in

        hidden: { type: Boolean, default: false }, // admin-hidden from reels feed
        likes: [{ type: mongoose.Schema.Types.ObjectId, ref: 'User' }],
        comments: [
          {
            user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
            text: String,
            createdAt: { type: Date, default: Date.now }
          }
        ],
        views: { type: Number, default: 0 },
        shares: { type: Number, default: 0 },
        createdAt: { type: Date, default: Date.now }
      },
    ],
    portfolioLinks: [
      {
        type: String,
        trim: true,
      },
    ],
    // Category picked at registration (Step 2, "Related Category"), e.g. "Health".
    // When "Others" is picked, professionCategoryOther holds what the user typed.
    professionCategory: {
      type: String,
      trim: true,
      default: null,
    },
    // Short human-readable ID used by admins (QC + sequential number, e.g. QC100001).
    userCode: {
      type: String,
      trim: true,
      uppercase: true,
      unique: true,
      sparse: true,
    },
    professionCategoryOther: {
      type: String,
      trim: true,
      maxlength: 60,
      default: null,
    },
    serviceCategories: [
      {
        type: mongoose.Schema.Types.Mixed, // Accepts both ObjectId and String
        // Can be ObjectId reference or plain string (for fallback categories)
      },
    ],
    consultationModes: {
      chat: {
        type: Boolean,
        default: true,
      },
      audio: {
        type: Boolean,
        default: true,
      },
      video: {
        type: Boolean,
        default: true,
      },
      live: {
        type: Boolean,
        default: true,
      },
    },
    availability: [
      {
        day: {
          type: String,
          enum: [
            "monday",
            "tuesday",
            "wednesday",
            "thursday",
            "friday",
            "saturday",
            "sunday",
          ],
        },
        slots: [
          {
            start: String, // HH:MM format
            end: String,
          },
        ],
      },
    ],
    rates: {
      chat: {
        type: Number,
        default: 0,
      },
      // Unified audio/video rates (no difference between audio and video)
      perMinute: {
        audioVideo: {
          type: Number,
          default: 3, // Default ₹3 per minute for new providers
        },
        // Legacy fields for backward compatibility
        audio: {
          type: Number,
          default: 3, // Default ₹3 per minute
        },
        video: {
          type: Number,
          default: 3, // Default ₹3 per minute
        },
      },
      perHour: {
        audioVideo: {
          type: Number,
          default: 0,
        },
        // Legacy fields for backward compatibility
        audio: {
          type: Number,
          default: 3, // Default ₹3 per minute
        },
        video: {
          type: Number,
          default: 3, // Default ₹3 per minute
        },
      },
      // Default charge type for display
      defaultChargeType: {
        type: String,
        enum: ["per-minute", "per-hour"],
        default: "per-minute",
      },
      // Legacy fields for backward compatibility
      audio: {
        type: Number,
        default: 0,
      },
      video: {
        type: Number,
        default: 0,
      },
      live: {
        type: Number,
        default: 0,
      },
      chargeType: {
        type: String,
        enum: ["per-minute", "per-hour"],
        default: "per-minute",
      },
    },
    bankDetails: {
      accountNumber: String,
      ifscCode: String,
      accountHolderName: String,
      bankName: String,
    },
    // Withdrawals are paid to this UPI ID (editable by the user)
    upiDetails: {
      name: String,
      upiId: String,
      updatedAt: Date,
    },
    wallet: {
      type: Number,
      default: 0,
    },
    earnings: {
      type: Number,
      default: 0,
    },
    totalSpent: {
      type: Number,
      default: 0,
      min: 0,
    },
    isEmailVerified: {
      type: Boolean,
      default: false,
    },
    isMobileVerified: {
      type: Boolean,
      default: false,
    },
    isAadharVerified: {
      type: Boolean,
      default: false,
    },
    isServiceProvider: {
      type: Boolean,
      default: false,
    },
    // User role field for analytics and filtering
    role: {
      type: String,
      enum: ["user", "provider"],
      default: function () {
        return this.isServiceProvider ? "provider" : "user";
      },
    },
    // Provider verification status
    providerVerificationStatus: {
      type: String,
      enum: ["pending", "verified", "rejected"],
      default: "pending",
    },
    verificationNotes: {
      type: String,
      default: "",
    },
    verifiedAt: {
      type: Date,
    },
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
    },
    correctionRequested: {
      type: Boolean,
      default: false,
    },
    correctionNote: {
      type: String,
      default: "",
    },
    isAdmin: {
      type: Boolean,
      default: false,
    },
    isProfileHidden: {
      type: Boolean,
      default: false,
    },
    isOnline: {
      type: Boolean,
      default: false,
    },
    profileViews: {
      type: Number,
      default: 0,
    },
    status: {
      type: String,
      enum: ["active", "inactive", "suspended"],
      default: "active",
    },
    consultationStatus: {
      type: String,
      enum: ["available", "busy", "offline"],
      default: "available",
    },
    subscription: {
      plan: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Subscription",
      },
      startDate: Date,
      endDate: Date,
      isActive: {
        type: Boolean,
        default: false,
      },
    },
    rating: {
      average: {
        type: Number,
        default: 0,
      },
      count: {
        type: Number,
        default: 0,
      },
      totalStars: {
        type: Number,
        default: 0,
      },
      reviews: [
        {
          consultationId: {
            type: mongoose.Schema.Types.ObjectId,
            ref: "Consultation",
          },
          userId: {
            type: mongoose.Schema.Types.Mixed, // Support both ObjectId and string for guest users
          },
          userName: String,
          stars: {
            type: Number,
            min: 1,
            max: 5,
            required: true,
          },
          review: String,
          tags: [String],
          createdAt: {
            type: Date,
            default: Date.now,
          },
        },
      ],
    },

    // Provider status tracking
    isInCall: {
      type: Boolean,
      default: false,
    },
    currentConsultationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Consultation",
      default: null,
    },
    socialLogins: {
      google: String,
      facebook: String,
      apple: String,
    },
    fcmTokens: [String],
    lastActive: {
      type: Date,
      default: Date.now,
    },

    // Consultation role tracking for provider-to-provider consultations
    consultationRoles: [
      {
        consultationId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Consultation",
        },
        role: {
          type: String,
          enum: ["client", "provider"],
          required: true,
        },
        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],

    // Track provider-to-provider consultations
    providerToProviderConsultations: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Consultation",
      },
    ],

    // Featured/Recommended provider (set by admin)
    isFeatured: {
      type: Boolean,
      default: false,
    },
    featuredAt: {
      type: Date,
      default: null,
    },

    // Security Question for password recovery
    securityQuestion: {
      type: String,
      default: null,
    },
    securityAnswer: {
      type: String,
      select: false, // Don't return in queries by default
      default: null,
    },

    // Admin-granted special recognition (Recommended badge)
    isRecommended: {
      type: Boolean,
      default: false,
    },
    recommendedAt: {
      type: Date,
      default: null,
    },

    // First-earning milestone — set to true the first time a provider earns money
    // Used to trigger the in-app "Congratulations!" celebration popup
    hasFirstEarning: {
      type: Boolean,
      default: false,
    },

    // Follow system
    following: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
    followers: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
    ],

    // Block and Report functionality
    blockedUsers: [
      {
        userId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        // "Guest" when the blocked person is a guest (not in the User collection)
        userType: { type: String, enum: ["User", "Guest"], default: "User" },
        blockedAt: {
          type: Date,
          default: Date.now,
        },
        reason: String,
      },
    ],
    
    reportedUsers: [
      {
        userId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        reportedAt: {
          type: Date,
          default: Date.now,
        },
        reason: {
          type: String,
          required: true,
        },
        description: String,
        status: {
          type: String,
          enum: ["pending", "reviewed", "resolved"],
          default: "pending",
        },
      },
    ],

    // ── Referral system ───────────────────────────────────────────────────
    // Unique code this user can share with friends (generated at registration)
    referralCode: {
      type: String,
      unique: true,
      sparse: true,
      uppercase: true,
      trim: true,
    },
    // The user who referred this person (set once at registration)
    referredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    // How many people have registered using this user's referral code
    referralCount: {
      type: Number,
      default: 0,
    },
    // Cumulative wallet credit earned through successful referrals
    referralEarnings: {
      type: Number,
      default: 0,
    },
    // Set at registration when a referral code was used; the referrer is
    // credited (once) when this user's KYC is approved.
    referralRewardPending: { type: Boolean, default: false },
    referralRewardCreditedAt: { type: Date, default: null },
    // Part of `wallet` that came from referral credits. It can be spent on
    // calls / live streams / subscriptions (and is spent FIRST), but it can
    // never be withdrawn. Always 0 <= promoBalance <= wallet. Kept in step by
    // the save hooks below; withdrawals only use wallet - promoBalance.
    promoBalance: {
      type: Number,
      default: 0,
      min: 0,
    },

    // Account deactivation / deletion fields
    deactivatedAt: { type: Date, default: null },
    reactivatedAt: { type: Date, default: null },
    deletionRequested: { type: Boolean, default: false },
    deletionRequestedAt: { type: Date, default: null },
    deletionReason: { type: String, default: '' },
    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    deletedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin', default: null },
  },
  {
    timestamps: true,
  }
);

// Index for better query performance (unique indexes handled by schema)
UserSchema.index({ "place.city": 1 });
UserSchema.index({ "place.coordinates.lat": 1, "place.coordinates.lng": 1 });
UserSchema.index({ skills: 1 });
UserSchema.index({ isServiceProvider: 1 });
UserSchema.index({ "rating.average": -1 });
UserSchema.index({ referralCode: 1 }); // fast lookup when validating a code at registration
UserSchema.index({ referredBy: 1 });   // fast lookup when fetching referred-users list

// Hash password before saving
UserSchema.pre("save", async function (next) {
  // `return` matters: without it an unchanged (already hashed) password was
  // hashed again on every save of a user loaded with +password (e.g. login).
  if (!this.isModified("password")) {
    return next();
  }

  if (this.password) {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
  }

  next();
});

// Compare password method
UserSchema.methods.comparePassword = async function (candidatePassword) {
  if (!this.password) return false;
  return await bcrypt.compare(candidatePassword, this.password);
};

// Generate auth token
UserSchema.methods.generateAuthToken = function () {
  return jwt.sign(
    {
      id: this._id,
      mobile: this.mobile,
      isAdmin: this.isAdmin || false, // Include isAdmin in JWT payload
    },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRE || "30d" }
  );
};

// Generate refresh token
UserSchema.methods.generateRefreshToken = function () {
  return jwt.sign({ id: this._id }, process.env.JWT_REFRESH_SECRET, {
    expiresIn: process.env.JWT_REFRESH_EXPIRE || "90d",
  });
};

// ── Referral credit is spent first ─────────────────────────────────────────
// Every wallet debit in the app is "change user.wallet, then save()". These
// hooks see how much the wallet went down and take that from promoBalance
// first (referral money is used before added/earned money). Withdrawals set
// `user.$locals.isWithdrawal = true`: they may only use non-referral money, so
// they don't reduce promoBalance. The update is one atomic write, so it works
// even when the user was loaded without the promoBalance field.
UserSchema.post('init', function () {
  this.$locals.walletAtLoad = this.wallet;
});
UserSchema.pre('save', async function (next) {
  if (this.isNew && !this.userCode) {
    try {
      this.userCode = await require('../utils/userCode').nextUserCode();
    } catch (err) {
      return next(err);
    }
  }
  next();
});
UserSchema.pre('save', function (next) {
  this.$locals.walletSpent = 0;
  if (!this.isNew && this.isModified('wallet') && typeof this.$locals.walletAtLoad === 'number') {
    const spent = this.$locals.walletAtLoad - (this.wallet || 0);
    if (spent > 0) this.$locals.walletSpent = spent;
  }
  next();
});
UserSchema.post('save', async function (doc) {
  const spent = doc.$locals.walletSpent || 0;
  const isWithdrawal = !!doc.$locals.isWithdrawal;
  doc.$locals.walletAtLoad = doc.wallet;
  doc.$locals.walletSpent = 0;
  doc.$locals.isWithdrawal = false;
  if (spent <= 0) return;
  try {
    const reduce = isWithdrawal ? 0 : spent;
    await doc.constructor.updateOne(
      { _id: doc._id, promoBalance: { $gt: 0 } },
      [{
        $set: {
          promoBalance: {
            $round: [{
              $max: [0, { $min: [{ $subtract: ['$promoBalance', reduce] }, { $max: [0, '$wallet'] }] }],
            }, 2],
          },
        },
      }]
    );
  } catch (err) {
    console.error('promoBalance update failed:', err.message);
  }
});

module.exports = mongoose.model("User", UserSchema);
