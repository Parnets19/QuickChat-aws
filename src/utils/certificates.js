// Shared rules for provider professional certificates.

// Maximum certificates per provider: registration and later additions share it.
// Rejected certificates stay on record but don't count toward the limit.
const MAX_PROFESSIONAL_CERTIFICATES = 6;

// The certificate list, falling back to the single legacy field.
const getCertificateList = (user) => {
  if (Array.isArray(user?.professionalCertificates) && user.professionalCertificates.length > 0) {
    return user.professionalCertificates;
  }
  return user?.professionalCertificate?.url ? [user.professionalCertificate] : [];
};

const countActiveCertificates = (list) =>
  (list || []).filter((c) => c?.url && c.status !== 'rejected').length;

module.exports = { MAX_PROFESSIONAL_CERTIFICATES, getCertificateList, countActiveCertificates };
