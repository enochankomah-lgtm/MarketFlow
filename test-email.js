
"use strict";

require("dotenv").config({ path: "./.env" });

const {
    sendEmail,
    verifyEmailConnection
} = require("./utils/mailer");

async function testEmail() {

    try {

        console.log("----------------------------------");
        console.log("Testing MarketFlow Brevo configuration...");
        console.log("----------------------------------");

        // Check recipient
        const testRecipient = process.env.TEST_EMAIL;

        if (!testRecipient) {
            throw new Error(
                "Missing TEST_EMAIL in your .env file."
            );
        }

        // Verify Brevo connection
        const configured = await verifyEmailConnection();

        if (!configured) {
            throw new Error(
                "Brevo email configuration or connection failed."
            );
        }

        console.log("Brevo connection successful!");
        console.log("Sending test email to:", testRecipient);

        // Send test email
        const result = await sendEmail({

            to: testRecipient,

            subject: "MarketFlow - Brevo Email Configuration Test",

            text: `
Congratulations!

MarketFlow can now send emails using Brevo.

Your email delivery system is working successfully.

MarketFlow can now send account invitations,
password-reset links and notifications.
            `,

            html: `
                <div style="
                    font-family:Arial,sans-serif;
                    padding:25px;
                    color:#1f2937;
                ">

                    <h2 style="color:#166534;">
                        Welcome to MarketFlow!
                    </h2>

                    <p>
                        Your email delivery system is working successfully.
                    </p>

                    <p>
                        MarketFlow is now configured to use Brevo
                        for account invitations, password-reset links
                        and notifications.
                    </p>

                    <hr>

                    <p style="
                        color:#64748b;
                        font-size:12px;
                    ">
                        This is an automated test email from MarketFlow.
                    </p>

                </div>
            `

        });

        console.log("----------------------------------");
        console.log("TEST EMAIL SENT SUCCESSFULLY!");
        console.log("Provider: Brevo");
        console.log("Recipient:", testRecipient);
        console.log("Message ID:", result.messageId);
        console.log("----------------------------------");

    } catch (error) {

        console.error("----------------------------------");
        console.error("TEST EMAIL FAILED:", error.message);
        console.error("----------------------------------");

        process.exitCode = 1;
    }
}

testEmail();
