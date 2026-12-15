const express = require("express");
const { protect } = require("../middlewares/auth");
const { User, Guest, Transaction } = require("../models");

const { walletSplit } = require("../utils/walletBalance");
const router = express.Router();

// GET /api/wallet/balance - Get current wallet balance
router.get("/balance", protect, async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const isGuest = req.user.isGuest;

    console.log("💰 WALLET BALANCE REQUEST:", {
      userId,
      isGuest,
      timestamp: new Date().toISOString(),
    });

    let user;
    if (isGuest) {
      user = await Guest.findById(userId).select("wallet name");
    } else {
      user = await User.findById(userId).select(
        "wallet promoBalance fullName totalSpent earnings"
      );
    }

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    const walletBalance = user.wallet || 0;
    const userName = isGuest ? user.name : user.fullName;

    console.log("💰 WALLET BALANCE RESPONSE:", {
      userId,
      userName,
      walletBalance,
      totalSpent: user.totalSpent || 0,
      earnings: user.earnings || 0,
    });

    res.json({
      success: true,
      data: {
        walletBalance,
        // Breakdown: referral credit (calls only) + withdrawable money
        referralCredit: walletSplit(user).referralCredit,
        withdrawableBalance: walletSplit(user).withdrawableBase,
        totalSpent: user.totalSpent || 0,
        earnings: user.earnings || 0,
        userName,
      },
    });
  } catch (error) {
    console.error("❌ WALLET BALANCE ERROR:", error);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
});

// GET /api/wallet/summary - Lifetime totals for the Wallet & Transactions report
// Recharged: wallet top-ups. Referral: referral credits. Credited: all money in
// (includes recharges, referral credits, earnings, refunds). Debited: all money out.
router.get("/summary", protect, async (req, res) => {
  try {
    const mongoose = require("mongoose");
    const userId = req.user.id || req.user._id;
    const isGuest = req.user.isGuest;
    const owner = isGuest
      ? await Guest.findById(userId).select("wallet")
      : await User.findById(userId).select("wallet");
    if (!owner) {
      return res.status(404).json({ success: false, message: "User not found" });
    }
    const oid = new mongoose.Types.ObjectId(String(userId));
    const CREDIT = ["earning", "deposit", "credit", "bonus", "refund", "wallet_credit"];
    const DEBIT = ["debit", "withdrawal", "penalty", "consultation_payment", "wallet_debit", "payout"];
    const abs = { $abs: { $ifNull: ["$amount", 0] } };
    const sumIf = (cond) => ({ $sum: { $cond: [cond, abs, 0] } });
    const [row] = await Transaction.aggregate([
      { $match: { $or: [{ user: oid }, { userId: oid }], status: "completed" } },
      {
        $group: {
          _id: null,
          recharged: sumIf({ $eq: ["$category", "deposit"] }),
          // Referral credits are saved as type "bonus" with a "Referral credit" description
          referral: sumIf({
            $and: [
              { $in: ["$type", CREDIT] },
              { $regexMatch: { input: { $ifNull: ["$description", ""] }, regex: "referral", options: "i" } },
            ],
          }),
          credited: sumIf({ $in: ["$type", CREDIT] }),
          debited: sumIf({ $in: ["$type", DEBIT] }),
        },
      },
    ]);
    const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
    res.json({
      success: true,
      data: {
        recharged: round(row?.recharged),
        referral: round(row?.referral),
        credited: round(row?.credited),
        debited: round(row?.debited),
        balance: round(owner.wallet),
      },
    });
  } catch (error) {
    console.error("❌ WALLET SUMMARY ERROR:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
});
// GET /api/wallet/withdrawal-history - Get withdrawal history
router.get("/withdrawal-history", protect, async (req, res) => {
  try {
    const userId = req.user.id || req.user._id;
    const { page = 1, limit = 20 } = req.query;

    console.log("📜 WITHDRAWAL HISTORY REQUEST:", {
      userId,
      page,
      limit,
      timestamp: new Date().toISOString(),
    });

    // Find withdrawal transactions
    const withdrawals = await Transaction.find({
      user: userId,
      type: "WITHDRAWAL",
    })
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip((parseInt(page) - 1) * parseInt(limit))
      .select("amount status description createdAt");

    const total = await Transaction.countDocuments({
      user: userId,
      type: "WITHDRAWAL",
    });

    console.log("📜 WITHDRAWAL HISTORY RESPONSE:", {
      userId,
      count: withdrawals.length,
      total,
    });

    res.json({
      success: true,
      data: {
        withdrawals,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total,
          pages: Math.ceil(total / parseInt(limit)),
        },
      },
    });
  } catch (error) {
    console.error("❌ WITHDRAWAL HISTORY ERROR:", error);
    res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
});

module.exports = router;
