// "My Professional Category" options — shown at registration (Step 2) and in
// Edit Profile. Keep in sync with QuickChatApp/src/config/professionCategories.js.
const PROFESSION_CATEGORIES = [
  'Business & Services',
  'Career Discussion',
  'Construction & Real Estate',
  'Education',
  'Engineering & Architect',
  'Entertainment',
  'Finance',
  'Food / Cooking',
  'Govt & Public services',
  'Health',
  'Legal & Law',
  'Manufacturing, Trade & Logistics',
  'Motivation',
  'Others',
  'Relationship / Family',
  'Religious / Devotional',
  'Sales, Marketing & HR',
  'Singing',
  'Sports / Cricket',
  'Technology / AI',
  'Travel',
  'Village / Agriculture',
];

// Older name still stored on some accounts; accepted so their profile can be saved.
const LEGACY_PROFESSION_CATEGORIES = ['Business'];

const isValidProfessionCategory = (value) =>
  PROFESSION_CATEGORIES.includes(value) || LEGACY_PROFESSION_CATEGORIES.includes(value);

/**
 * Validates { professionCategory, professionCategoryOther } from a request.
 * Returns { error } or { category, other } (other is null unless "Others").
 */
const cleanProfessionCategory = (professionCategory, professionCategoryOther) => {
  if (!isValidProfessionCategory(professionCategory)) {
    return { error: 'Please choose a valid Related Category.' };
  }
  if (professionCategory !== 'Others') return { category: professionCategory, other: null };
  const other = String(professionCategoryOther || '').trim().slice(0, 60);
  if (!other) return { error: 'Please specify your category.' };
  return { category: professionCategory, other };
};

module.exports = {
  PROFESSION_CATEGORIES,
  LEGACY_PROFESSION_CATEGORIES,
  isValidProfessionCategory,
  cleanProfessionCategory,
};
