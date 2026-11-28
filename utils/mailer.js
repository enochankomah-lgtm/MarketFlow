
"use strict";

// ======================================================
// MARKETFLOW - BREVO EMAIL CONFIGURATION
// ======================================================

const BREVO_API_URL = "https://api.brevo.com/v3/smtp/email";
const BREVO_ACCOUNT_URL = "https://api.brevo.com/v3/account";

const API_KEY = process.env.BREVO_API_KEY;
const SENDER_EMAIL = process.env.BREVO_SENDER_EMAIL;
const SENDER_NAME = process.env.BREVO_SENDER_NAME || "MarketFlow";

const emailConfigured = Boolean(
    API_KEY &&
    SENDER_EMAIL &&
    SENDER_NAME
);

// ======================================================
// VERIFY BREVO CONNECTION
// ======================================================

async function verifyEmailConnection() {

    if (!emailConfigured) {

        console.error(
            "MarketFlow Brevo configuration is incomplete."
        );

        if (!API_KEY) {
            console.error("Missing BREVO_API_KEY.");
        }

        if (!SENDER_EMAIL) {
            console.error("Missing BREVO_SENDER_EMAIL.");
        }

        return false;
    }

    try {

        const response = await fetch(BREVO_ACCOUNT_URL, {

            method: "GET",

            headers: {
                "api-key": API_KEY,
                "accept": "application/json"
            },

            signal: AbortSignal.timeout(20000)

        });

        if (!response.ok) {

            const error = await response.text();

            console.error(
                "Brevo connection failed:",
                response.status,
                error
            );

            return false;
        }

        const account = await response.json();

        console.log("----------------------------------");
        console.log("MARKETFLOW EMAIL CONFIGURATION");
        console.log("Provider: Brevo API");
        console.log("Sender:", SENDER_EMAIL);
        console.log("Transport: HTTPS");
        console.log("Configuration: Ready");
        console.log("Brevo account verified:", Boolean(account.email));
        console.log("----------------------------------");

        return true;

    } catch (error) {

        console.error(
            "Brevo connection failed:",
            error.message
        );

        return false;
    }
}

// ======================================================
// REUSABLE EMAIL SENDER
// ======================================================

async function sendEmail({ to, subject, html, text }) {

    if (!emailConfigured) {

        throw new Error(
            "Brevo email service is not configured."
        );
    }

    if (!to || !subject || (!html && !text)) {

        throw new Error(
            "Recipient, subject and email content are required."
        );
    }

    // Support one recipient or multiple recipients.
    const recipients = (Array.isArray(to) ? to : [to])
        .map(recipient => {
            if (typeof recipient === "string") {
                return { email: recipient };
            }

            return recipient;
        });

    if (
        recipients.some(
            recipient => !recipient || !recipient.email
        )
    ) {
        throw new Error("Invalid recipient email address.");
    }

    // Brevo accepts HTML or plain-text content.
    const emailContent = html
        ? { htmlContent: html }
        : { textContent: text };

    try {

        const response = await fetch(BREVO_API_URL, {

            method: "POST",

            headers: {
                "api-key": API_KEY,
                "Content-Type": "application/json",
                "Accept": "application/json"
            },

            body: JSON.stringify({

                sender: {
                    name: SENDER_NAME,
                    email: SENDER_EMAIL
                },

                to: recipients,

                subject,

                ...emailContent

            }),

            signal: AbortSignal.timeout(20000)

        });

        const result = await response.json();

        if (!response.ok) {

            const errorMessage =
                result.message ||
                result.code ||
                "Email delivery failed.";

            console.error(
                "Brevo API error:",
                response.status,
                errorMessage
            );

            throw new Error(
                `Brevo API error (${response.status}): ${errorMessage}`
            );
        }

        console.log(
            "MarketFlow email sent successfully!",
            result.messageId
        );

        // Maintain compatibility with existing callers.
        return {
            ...result,
            messageId: result.messageId
        };

    } catch (error) {

        console.error(
            "MarketFlow email delivery failed:",
            error.message
        );

        throw error;
    }
}

// ======================================================
// EXPORTS
// ======================================================

module.exports = {
    verifyEmailConnection,
    sendEmail
};
