const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Looks like a User ID (QC100001, qc100001, or a partial such as "QC1000").
const looksLikeUserCode = (s) => /^qc\d*$/i.test(String(s).trim());

/**
 * $or clauses matching a user by name, email, mobile, profession or userCode.
 * An exact/full userCode match is case-insensitive via uppercase normalisation.
 */
const buildUserSearchClauses = (search) => {
  const term = String(search || '').trim().slice(0, 100);
  if (!term) return [];
  const rx = { $regex: escapeRegex(term), $options: 'i' };
  const clauses = [{ fullName: rx }, { email: rx }, { mobile: rx }, { profession: rx }, { userCode: rx }];
  return clauses;
};

/**
 * Resolves user _ids whose userCode matches `term` (case-insensitive, partial).
 * For admin pages whose search is a name search over a referenced user.
 */
const findUserIdsByCode = async (User, term) => {
  const t = String(term || '').trim().slice(0, 40);
  if (!t) return [];
  const rows = await User.find({ userCode: { $regex: escapeRegex(t), $options: 'i' } })
    .select('_id')
    .limit(200)
    .lean();
  return rows.map((r) => r._id);
};

module.exports = { escapeRegex, looksLikeUserCode, buildUserSearchClauses, findUserIdsByCode };
