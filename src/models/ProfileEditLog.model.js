const mongoose = require('mongoose');

const ProfileEditLogSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    userName: String,
    userMobile: String,
    changes: [
      {
        field: { type: String, required: true },
        label: String,
        // text | image | video | list | media
        kind: String,
        oldValue: mongoose.Schema.Types.Mixed,
        newValue: mongoose.Schema.Types.Mixed,
        // Only list changes have these. `default: undefined` stops Mongoose
        // from adding empty lists to every change (which made text changes
        // look like list changes in the admin page).
        added: { type: [String], default: undefined },
        removed: { type: [String], default: undefined },
        _id: false,
      },
    ],
    userCode: String,
    // profile | reel (old logs have neither)
    entity: { type: String, default: 'profile' },
    // update | create | delete
    action: { type: String, default: 'update' },
    reel: {
      id: mongoose.Schema.Types.ObjectId,
      thumbnailUrl: String,
      videoUrl: String,
      caption: String,
      _id: false,
    },
    source: String,
    ip: String,
    userAgent: String,
  },
  {
    timestamps: true,
  }
);

ProfileEditLogSchema.index({ user: 1, createdAt: -1 });
ProfileEditLogSchema.index({ createdAt: -1 });

module.exports = mongoose.model('ProfileEditLog', ProfileEditLogSchema);
