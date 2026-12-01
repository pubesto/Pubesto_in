/**
 * Guest checkout: shoppers can order without logging in. Email is optional, so an order
 * (and the customer account created for it in the background) needs a stand-in email
 * when only a phone number is given. The `.invalid` domain (RFC 2606) can never receive
 * mail, and isGuestPlaceholderEmail lets senders skip it.
 */

export const GUEST_EMAIL_DOMAIN = "guest.pubesto.invalid"

/** Last 10 digits of an Indian mobile number, e.g. "+91 98765 43210" -> "9876543210". */
export function indianMobileDigits(phone: string | null | undefined) {
  return String(phone || "").replace(/\D/g, "").slice(-10)
}

/** Stand-in email for a phone-only customer, e.g. "919876543210@guest.pubesto.invalid". */
export function guestEmailForPhone(phone: string) {
  return `91${indianMobileDigits(phone)}@${GUEST_EMAIL_DOMAIN}`
}

export function isGuestPlaceholderEmail(email: string | null | undefined) {
  return String(email || "").trim().toLowerCase().endsWith(`@${GUEST_EMAIL_DOMAIN}`)
}
