// Shared by index.html, progress.html and team.html: localised text and icons for member notifications.
// The database stores English text plus structured metadata; milestone and referral notifications are
// rendered from that metadata in the member's language. Always assign the result with textContent.
(() => {
  const t = (value, parameters) => window.TRUSTGIFT_I18N?.translate(value, parameters) ?? value;

  const ICONS = {
    board_progress: "📈",
    referral_registered: "👥",
    referral_payment_confirmed: "✅",
    entry_approved: "🎉",
    next_tier_available: "🚀",
    referral_payout_paid: "💸"
  };

  function copy(item) {
    const meta = item?.metadata && typeof item.metadata === "object" ? item.metadata : {};
    const planName = meta.plan_key ? String(meta.plan_key).charAt(0).toUpperCase() + String(meta.plan_key).slice(1) : "";
    if (item?.type === "board_progress" && Number.isFinite(Number(meta.remaining))) {
      const remaining = Number(meta.remaining);
      return {
        title: t("Board progress"),
        body: remaining === 0
          ? t("Your {plan} board is complete: all 10 positions are filled.", { plan: planName })
          : remaining === 1
            ? t("1 person left to complete the {plan} board.", { plan: planName })
            : t("{count} people left to complete the {plan} board.", { count: remaining, plan: planName })
      };
    }
    if (item?.type === "referral_registered" && meta.username) {
      return {
        title: t("A new member joined your team"),
        body: t("@{username} signed up with your referral link.", { username: String(meta.username) })
      };
    }
    if (item?.type === "referral_payment_confirmed" && meta.username) {
      return {
        title: t("A referral payment was confirmed"),
        body: t("@{username}'s payment was confirmed. {done} of {size} toward your next payout.", {
          username: String(meta.username),
          done: Number(meta.batch_progress ?? 0),
          size: Number(meta.batch_size ?? 6)
        })
      };
    }
    return { title: t(item?.title ?? ""), body: t(item?.body ?? "") };
  }

  window.TRUSTGIFT_NOTIFY = { ICONS, copy };
})();
