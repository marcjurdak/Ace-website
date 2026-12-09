// ACE site settings. These values are public by design (they are safe to share).
window.ACE_CONFIG = {
  SUPABASE_URL: "https://dfevycnaybnryozlntij.supabase.co",
  SUPABASE_KEY: "sb_publishable_zcnxkwiSxdgjQaauWBbHog_zaLTSfZl",
  // The Meta pixel is also saved in the admin, and that stays the place to change
  // it. It is repeated here only so the pixel can start before the settings have
  // been fetched: a visitor who leaves after a second was never counted otherwise.
  // If this and the admin ever disagree, the admin wins and the console says so.
  META_PIXEL_ID: "1955746225394122"
};
