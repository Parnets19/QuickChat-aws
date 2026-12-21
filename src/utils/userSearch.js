const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Looks like a User ID (QC0001, qc0001, or a partial such as "QC00").
const looksLikeUserCode = (s) => /^qc\d*$/i.test(String(s).trim());
// "qc1" or "QC01" also finds QC0001 (zero padding ignored).
const userCodeExactRegex = (s) => {
  const m = /^qc0*(\d+)$/i.exec(String(s).trim());
  return m ? new RegExp(`^QC0*${m[1]}$`, 'i') : null;
};

/**
 * $or clauses matching a user by name, email, mobile, profession or userCode.
 * An exact/full userCode match is case-insensitive via uppercase normalisation.
 */
const buildUserSearchClauses = (search) => {
  const term = String(search || '').trim().slice(0, 100);
  if (!term) return [];
  const rx = { $regex: escapeRegex(term), $options: 'i' };
  const clauses = [{ fullName: rx }, { email: rx }, { mobile: rx }, { profession: rx }, { userCode: rx }];
  const exact = userCodeExactRegex(term);
  if (exact) clauses.push({ userCode: exact });
  return clauses;
};

/**
 * Resolves user _ids whose userCode matches `term` (case-insensitive, partial).
 * For admin pages whose search is a name search over a referenced user.
 */
const findUserIdsByCode = async (User, term) => {
  const t = String(term || '').trim().slice(0, 40);
  if (!t) return [];
  const exact = userCodeExactRegex(t);
  const rx = { $regex: escapeRegex(t), $options: 'i' };
  const rows = await User.find(exact ? { $or: [{ userCode: rx }, { userCode: exact }] } : { userCode: rx })
    .select('_id')
    .limit(200)
    .lean();
  return rows.map((r) => r._id);
};

module.exports = { escapeRegex, looksLikeUserCode, buildUserSearchClauses, findUserIdsByCode };
