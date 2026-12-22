// Do's and Don'ts sent to every new account (same text as the app / website popup).
// Keep in sync with QuickChatApp/src/components/common/DosAndDontsModal.jsx and
// Quick-Chat-frontend/src/components/DosAndDontsModal.jsx.
const DOS_AND_DONTS_TITLE = "Do's and Don'ts";

const DOS_AND_DONTS_POINTS = [
  {
    kind: 'dont',
    title: 'Do not share your personal number',
    text: 'To avoid privacy loss, unwanted calls, spam, harassment, number misuse, online fraud, WhatsApp privacy risks and personal data exposure.',
  },
  {
    kind: 'do',
    title: 'Always message first',
    text: "Call only after confirming the user's availability.",
  },
  {
    kind: 'do',
    title: 'Be respectful',
    text: "Avoid insulting, publicizing other people's private information, making statements that defame or libel anyone, violating intellectual property rights or behaving in any other inappropriate or illegal way. Non-adherence is liable to block your profile permanently on Quick Chat.",
  },
  {
    kind: 'do',
    title: 'Keep your profile genuine',
    text: 'A good bio about you, videos about your profession, genuine call charges and regular updating of your current location will help to attract more callers.',
  },
];

const dosAndDontsMessage = () =>
  DOS_AND_DONTS_POINTS.map((p) => `${p.kind === 'dont' ? "❌ DON'T" : '✅ DO'} – ${p.title}: ${p.text}`).join('\n\n');

// Saves it in the new user's notification list (web + app). Never throws.
const sendDosAndDontsNotification = async (userId, io) => {
  try {
    const { createNotification } = require('./notifications');
    await createNotification({
      userId,
      userType: 'user',
      title: DOS_AND_DONTS_TITLE,
      message: dosAndDontsMessage(),
      type: 'system',
      data: { action: 'dos_and_donts' },
      io,
    });
  } catch (err) {
    console.error("Do's and Don'ts notification failed:", err.message);
  }
};

module.exports = { DOS_AND_DONTS_TITLE, DOS_AND_DONTS_POINTS, dosAndDontsMessage, sendDosAndDontsNotification };
