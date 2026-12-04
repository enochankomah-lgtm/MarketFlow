"use strict";

const db = require("../Database/db");

const {
    initiateCreditMobileMoneyPayment
} = require("../services/paystackMobileMoney");

const {
    finalizeSaleIfEligible,
    syncSaleAmountPaidInternal
} = require("../controllers/splitPaymentController");



async function getCreditRequests(req, res) {
    try {
        const businessId = Number(req.user?.business_id);
        const branchId =
            req.user?.branch_id === null ||
            req.user?.branch_id === undefined ||
            req.user?.branch_id === ""
                ? null
                : Number(req.user.branch_id);

        if (!Number.isInteger(businessId) || businessId <= 0) {
            return res.status(403).json({
                success: false,
                message: "Invalid business information."
            });
        }

        const [requests] = await db.query(`
            SELECT
                scr.request_id,
                scr.business_id,
                scr.branch_id,
                scr.sale_id,
                scr.customer_id,

                scr.requested_amount,
                scr.approved_amount,
                scr.status,

                scr.requested_by,
                scr.approved_by,

                scr.request_note,
                scr.approval_note,
                scr.rejection_reason,

                scr.requested_at,
                scr.approved_at,

                s.invoice_number,
                s.GrandTotal,
                s.sale_status,

                c.customer_name,
                c.phone AS customer_phone,

                u.FirstName AS requester_first_name,
                u.LastName AS requester_last_name,

                COALESCE(pt.confirmed_amount, 0) AS total_repaid,

                COALESCE(pt.pending_amount, 0) AS pending_repayment,

                CASE
                    WHEN scr.approved_amount IS NULL THEN 0
                    ELSE GREATEST(
                        scr.approved_amount - COALESCE(pt.confirmed_amount, 0),
                        0
                    )
                END AS outstanding_amount

            FROM sale_credit_requests scr

            INNER JOIN sales s
                ON s.sale_id = scr.sale_id
                AND s.business_id = scr.business_id
                AND s.branch_id <=> scr.branch_id

            LEFT JOIN customers c
                ON c.customer_id = scr.customer_id
                AND c.business_id = scr.business_id

            INNER JOIN users u
                ON u.UserID = scr.requested_by
                AND u.business_id = scr.business_id

            LEFT JOIN (
                SELECT
                    credit_request_id,

                    SUM(
                        CASE
                            WHEN payment_status = 'Paid'
                            THEN GREATEST(
                                amount - COALESCE(change_given, 0),
                                0
                            )
                            ELSE 0
                        END
                    ) AS confirmed_amount,

                    SUM(
                        CASE
                            WHEN payment_status = 'Pending'
                            THEN amount
                            ELSE 0
                        END
                    ) AS pending_amount

                FROM payments

                WHERE business_id = ?
                  AND branch_id <=> ?
                  AND credit_request_id IS NOT NULL

                GROUP BY credit_request_id
            ) pt
                ON pt.credit_request_id = scr.request_id

            WHERE scr.business_id = ?
              AND scr.branch_id <=> ?

            ORDER BY
                CASE
                    WHEN scr.status = 'Pending' THEN 0
                    WHEN scr.status = 'Partially Settled' THEN 1
                    WHEN scr.status = 'Approved' THEN 2
                    ELSE 3
                END,
                scr.requested_at DESC
        `, [
            businessId,
            branchId,
            businessId,
            branchId
        ]);

        if (requests.length > 0) {
            const requestIds = requests.map(
                request => request.request_id
            );

            const placeholders = requestIds.map(() => "?").join(",");

            const [repayments] = await db.query(`
                SELECT
                    payment_id,
                    credit_request_id,
                    sale_id,
                    amount,
                    payment_method,
                    transaction_ref,
                    payment_status,
                    paid_at

                FROM payments

                WHERE business_id = ?
                  AND branch_id <=> ?
                  AND credit_request_id IN (${placeholders})

                ORDER BY paid_at DESC, payment_id DESC
            `, [
                businessId,
                branchId,
                ...requestIds
            ]);

            const repaymentMap = new Map();

            for (const repayment of repayments) {
                const requestId = Number(
                    repayment.credit_request_id
                );

                if (!repaymentMap.has(requestId)) {
                    repaymentMap.set(requestId, []);
                }

                repaymentMap.get(requestId).push(repayment);
            }

            for (const request of requests) {
                request.repayment_history =
                    repaymentMap.get(Number(request.request_id)) || [];
            }
        }

        if (
            req.xhr ||
            req.path.startsWith("/api/")
        ) {
            return res.json({
                success: true,
                requests
            });
        }

        return res.render("credit/approvals", {
            requests,
            user: req.user
        });

    } catch (error) {
        console.error("Get credit requests error:", error);

        if (
            req.xhr ||
            req.path.startsWith("/api/")
        ) {
            return res.status(500).json({
                success: false,
                message: "Unable to load Pay Later requests."
            });
        }

        return res.status(500).send(
            "Unable to load Pay Later requests."
        );
    }
}



/*
|--------------------------------------------------------------------------
| APPROVE CREDIT REQUEST
|--------------------------------------------------------------------------
*/


async function approveCreditRequest(req, res) {
    const connection = await db.getConnection();

    try {
        const businessId = Number(req.user.business_id);
        const adminId = Number(req.user.UserID);
        const branchId =
            req.user.branch_id === null ||
            req.user.branch_id === undefined ||
            req.user.branch_id === ""
                ? null
                : Number(req.user.branch_id);

        const requestId = Number(req.params.requestId);

        if (
            !Number.isInteger(requestId) ||
            requestId <= 0 ||
            !Number.isInteger(businessId) ||
            businessId <= 0 ||
            !Number.isInteger(adminId) ||
            adminId <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid credit approval information."
            });
        }

       if (
            branchId !== null &&
            (!Number.isInteger(branchId) || branchId <= 0)
        ) {
            return res.status(403).json({
                success: false,
                message: "Invalid branch information."
            });
        }

        const suppliedAmount = req.body?.approved_amount;

        await connection.beginTransaction();

        // Lock the credit request.
        const [rows] = await connection.query(`
            SELECT
                request_id,
                business_id,
                branch_id,
                sale_id,
                customer_id,
                requested_amount,
                approved_amount,
                status
            FROM sale_credit_requests
            WHERE request_id = ?
              AND business_id = ?
              AND branch_id <=> ?
            LIMIT 1
            FOR UPDATE
        `, [
            requestId,
            businessId,
            branchId
        ]);

        if (rows.length === 0) {
            throw Object.assign(
                new Error("Pay Later request was not found."),
                { statusCode: 404 }
            );
        }

        const request = rows[0];

        if (request.status !== "Pending") {
            throw Object.assign(
                new Error(
                    `This request has already been ${request.status.toLowerCase()}.`
                ),
                { statusCode: 409 }
            );
        }

        const requestedAmount = Number(request.requested_amount);

        const approvedAmount =
            suppliedAmount === undefined ||
            suppliedAmount === null ||
            String(suppliedAmount).trim() === ""
                ? requestedAmount
                : Number(suppliedAmount);

        const roundedApprovedAmount =
            Math.round(approvedAmount * 100) / 100;

        if (
            !Number.isFinite(roundedApprovedAmount) ||
            roundedApprovedAmount <= 0
        ) {
            throw Object.assign(
                new Error("Approved amount must be greater than zero."),
                { statusCode: 400 }
            );
        }

        if (roundedApprovedAmount > requestedAmount) {
            throw Object.assign(
                new Error(
                    "Approved amount cannot be greater than the requested amount."
                ),
                { statusCode: 400 }
            );
        }

        // Lock the associated sale.
        const [saleRows] = await connection.query(`
            SELECT
                sale_id,
                business_id,
                branch_id,
                GrandTotal,
                sale_status
            FROM sales
            WHERE sale_id = ?
              AND business_id = ?
              AND branch_id <=> ?
            LIMIT 1
            FOR UPDATE
        `, [
            request.sale_id,
            businessId,
            branchId
        ]);

        if (saleRows.length === 0) {
            throw Object.assign(
                new Error("The associated sale could not be found."),
                { statusCode: 404 }
            );
        }

        const sale = saleRows[0];

        if (sale.sale_status === "Cancelled") {
            throw Object.assign(
                new Error("A cancelled sale cannot receive credit approval."),
                { statusCode: 409 }
            );
        }

        // Recalculate the current balance from the payment ledger.
        const [paymentRows] = await connection.query(`
            SELECT
                COALESCE(
                    SUM(
                        CASE
                            WHEN payment_status = 'Paid'
                            THEN GREATEST(
                                amount - COALESCE(change_given, 0),
                                0
                            )
                            ELSE 0
                        END
                    ),
                    0
                ) AS actual_paid,

                COALESCE(
                    SUM(
                        CASE
                            WHEN payment_status = 'Pending'
                            THEN amount
                            ELSE 0
                        END
                    ),
                    0
                ) AS pending_amount

            FROM payments
            WHERE sale_id = ?
              AND business_id = ?
              AND branch_id <=> ?
        `, [
            request.sale_id,
            businessId,
            branchId
        ]);

        const actualPaid =
            Math.round(
                Number(paymentRows[0].actual_paid) * 100
            ) / 100;

        const pendingAmount =
            Math.round(
                Number(paymentRows[0].pending_amount) * 100
            ) / 100;

        const grandTotal = Number(sale.GrandTotal);

        const outstanding = Math.max(
            0,
            Math.round((grandTotal - actualPaid) * 100) / 100
        );

        // Do not approve credit for an amount already covered
        // by actual payments or an existing pending payment.
        const availableForCredit = Math.max(
            0,
            Math.round(
                (outstanding - pendingAmount) * 100
            ) / 100
        );

        if (roundedApprovedAmount > availableForCredit) {
            throw Object.assign(
                new Error(
                    `The approved amount exceeds the available credit balance of GH₵${availableForCredit.toFixed(2)}.`
                ),
                { statusCode: 400 }
            );
        }

        const approvalNote =
            String(req.body?.approval_note || "")
                .trim()
                .substring(0, 500);

        // Approve the credit.
        const [updateResult] = await connection.query(`
            UPDATE sale_credit_requests
            SET
                approved_amount = ?,
                status = 'Approved',
                approved_by = ?,
                approved_at = CURRENT_TIMESTAMP,
                approval_note = ?,
                rejection_reason = NULL
            WHERE request_id = ?
              AND business_id = ?
              AND branch_id <=> ?
              AND status = 'Pending'
        `, [
            roundedApprovedAmount,
            adminId,
            approvalNote || null,
            requestId,
            businessId,
            branchId
        ]);

        if (updateResult.affectedRows !== 1) {
            throw Object.assign(
                new Error("The credit request could not be approved."),
                { statusCode: 409 }
            );
        }

        // Reuse the split-payment finalisation process.
        // It will deduct stock only if the sale is fully covered
        // by actual payments and approved credit.
        const finalization = await finalizeSaleIfEligible(
            connection,
            {
                id: adminId,
                business_id: businessId,
                branch_id: branchId
            },
            request.sale_id
        );

        // Everything, including stock deductions, commits together.
        await connection.commit();

        return res.json({
            success: true,

            message: finalization.finalized
                ? "Pay Later request approved. The sale has been fulfilled and branch stock deducted."
                : "Pay Later request approved. The sale is awaiting confirmation of its remaining payment.",

            request: {
                request_id: requestId,
                sale_id: request.sale_id,
                requested_amount: requestedAmount,
                approved_amount: roundedApprovedAmount,
                status: "Approved",
                approved_by: adminId
            },

            sale: {
                sale_id: request.sale_id,
                sale_status: finalization.finalized
                    ? "Completed"
                    : "Pending",
                fulfilled: finalization.finalized,
                amount_paid: finalization.summary.totalPaid,
                outstanding: finalization.summary.outstanding
            }
        });

    } catch (error) {
        try {
            await connection.rollback();
        } catch (rollbackError) {
            console.error("Credit approval rollback error:", rollbackError);
        }

        console.error("Approve credit request error:", error);

        return res.status(error.statusCode || 500).json({
            success: false,
            message:
                error.message ||
                "Unable to approve the Pay Later request."
        });

    } finally {
        connection.release();
    }
}


async function rejectCreditRequest(req, res) {
    const connection = await db.getConnection();

    try {
        const businessId = Number(req.user?.business_id);
        const adminId = Number(req.user?.UserID);

        const branchId =
            req.user?.branch_id === null ||
            req.user?.branch_id === undefined ||
            req.user?.branch_id === ""
                ? null
                : Number(req.user.branch_id);

        const requestId = Number(req.params.requestId);

        if (
            !Number.isInteger(businessId) || businessId <= 0 ||
            !Number.isInteger(adminId) || adminId <= 0 ||
            !Number.isInteger(requestId) || requestId <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid credit rejection information."
            });
        }

        if (
            branchId !== null &&
            (!Number.isInteger(branchId) || branchId <= 0)
        ) {
            return res.status(403).json({
                success: false,
                message: "Invalid branch information."
            });
        }

        const rejectionReason = String(
            req.body?.rejection_reason || ""
        ).trim().substring(0, 500);

        if (!rejectionReason) {
            return res.status(400).json({
                success: false,
                message: "A rejection reason is required."
            });
        }

        await connection.beginTransaction();

        const [rows] = await connection.query(`
            SELECT
                request_id,
                status
            FROM sale_credit_requests
            WHERE request_id = ?
              AND business_id = ?
              AND branch_id <=> ?
            LIMIT 1
            FOR UPDATE
        `, [
            requestId,
            businessId,
            branchId
        ]);

        if (!rows.length) {
            throw Object.assign(
                new Error("Pay Later request was not found."),
                { statusCode: 404 }
            );
        }

        if (rows[0].status !== "Pending") {
            throw Object.assign(
                new Error(
                    `This request has already been ${String(rows[0].status).toLowerCase()}.`
                ),
                { statusCode: 409 }
            );
        }

        const [updateResult] = await connection.query(`
            UPDATE sale_credit_requests
            SET
                status = 'Rejected',
                approved_by = ?,
                approved_at = CURRENT_TIMESTAMP,
                rejection_reason = ?,
                approved_amount = NULL
            WHERE request_id = ?
              AND business_id = ?
              AND branch_id <=> ?
              AND status = 'Pending'
        `, [
            adminId,
            rejectionReason,
            requestId,
            businessId,
            branchId
        ]);

        if (updateResult.affectedRows !== 1) {
            throw Object.assign(
                new Error("The credit request could not be rejected."),
                { statusCode: 409 }
            );
        }

        await connection.commit();

        return res.json({
            success: true,
            message: "Pay Later request rejected.",
            request: {
                request_id: requestId,
                status: "Rejected",
                rejection_reason: rejectionReason
            }
        });

    } catch (error) {
        try {
            await connection.rollback();
        } catch (rollbackError) {
            console.error("Credit rejection rollback error:", rollbackError);
        }

        console.error("Reject credit request error:", error);

        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message ||
                "Unable to reject the Pay Later request."
        });

    } finally {
        connection.release();
    }
}


/*
|--------------------------------------------------------------------------
| SETTLE APPROVED CREDIT REQUEST
|--------------------------------------------------------------------------
*/

async function settleCreditRequest(req, res) {
    let connection = null;

    try {
        const user = req.user || req.session?.user;

        const businessId = Number(user?.business_id);
        const settledBy = Number(user?.UserID || user?.id);

        const branchId =
            user?.branch_id === null ||
            user?.branch_id === undefined ||
            user?.branch_id === ""
                ? null
                : Number(user.branch_id);

        const requestId = Number(req.params.requestId);

        const settlementAmount =
            Math.round(Number(req.body?.settled_amount) * 100) / 100;

        const settlementMethod =
            String(req.body?.settlement_method || "").trim();

        const settlementNote =
            String(req.body?.settlement_note || "")
                .trim()
                .substring(0, 500);

        const network =
            String(req.body?.network || "").trim().toLowerCase();

        const phone =
            String(req.body?.phone || "").trim();

        const email =
            user?.Email ||
            user?.email ||
            null;

        const allowedMethods = [
            "Cash",
            "Card",
            "Bank Transfer",
            "Mobile Money"
        ];

        const allowedNetworks = [
            "mtn",
            "telecel",
            "vod",
            "atl",
            "airteltigo"
        ];

        if (
            !Number.isInteger(businessId) ||
            businessId <= 0 ||
            !Number.isInteger(settledBy) ||
            settledBy <= 0 ||
            !Number.isInteger(requestId) ||
            requestId <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Invalid credit repayment information."
            });
        }

        if (
            branchId !== null &&
            (!Number.isInteger(branchId) || branchId <= 0)
        ) {
            return res.status(403).json({
                success: false,
                message: "Invalid branch information."
            });
        }

        if (
            !Number.isFinite(settlementAmount) ||
            settlementAmount <= 0
        ) {
            return res.status(400).json({
                success: false,
                message: "Repayment amount must be greater than zero."
            });
        }

        if (!allowedMethods.includes(settlementMethod)) {
            return res.status(400).json({
                success: false,
                message: "Invalid repayment method."
            });
        }

        if (settlementMethod === "Mobile Money") {
            if (!allowedNetworks.includes(network)) {
                return res.status(400).json({
                    success: false,
                    message: "Please select a valid Mobile Money network."
                });
            }

            if (!/^0\d{9}$/.test(phone)) {
                return res.status(400).json({
                    success: false,
                    message: "Enter a valid Ghana Mobile Money number."
                });
            }

            if (!email) {
                return res.status(400).json({
                    success: false,
                    message: "A valid user email is required for Mobile Money."
                });
            }
        }

        connection = await db.getConnection();
        await connection.beginTransaction();

        const [requestRows] = await connection.query(`
            SELECT
                request_id,
                business_id,
                branch_id,
                sale_id,
                approved_amount,
                status
            FROM sale_credit_requests
            WHERE request_id = ?
              AND business_id = ?
              AND branch_id <=> ?
            LIMIT 1
            FOR UPDATE
        `, [
            requestId,
            businessId,
            branchId
        ]);

        if (!requestRows.length) {
            throw Object.assign(
                new Error("Pay Later request was not found."),
                { statusCode: 404 }
            );
        }

        const request = requestRows[0];

        if (!["Approved", "Partially Settled"].includes(request.status)) {
            throw Object.assign(
                new Error(
                    `This credit cannot receive repayments because its status is ${request.status}.`
                ),
                { statusCode: 409 }
            );
        }

        const approvedAmount =
            Math.round(Number(request.approved_amount) * 100) / 100;

        if (!Number.isFinite(approvedAmount) || approvedAmount <= 0) {
            throw Object.assign(
                new Error("The approved credit amount is invalid."),
                { statusCode: 409 }
            );
        }

        const [paymentTotals] = await connection.query(`
            SELECT
                COALESCE(SUM(
                    CASE
                        WHEN payment_status = 'Paid'
                        THEN GREATEST(amount - COALESCE(change_given, 0), 0)
                        ELSE 0
                    END
                ), 0) AS confirmed_amount,

                COALESCE(SUM(
                    CASE
                        WHEN payment_status = 'Pending'
                        THEN amount
                        ELSE 0
                    END
                ), 0) AS pending_amount

            FROM payments
            WHERE credit_request_id = ?
              AND business_id = ?
              AND branch_id <=> ?
        `, [
            requestId,
            businessId,
            branchId
        ]);

        const confirmedAmount = Math.round(
            Number(paymentTotals[0].confirmed_amount) * 100
        ) / 100;

        const pendingAmount = Math.round(
            Number(paymentTotals[0].pending_amount) * 100
        ) / 100;

        const outstandingAmount = Math.max(
            0,
            Math.round((approvedAmount - confirmedAmount) * 100) / 100
        );

        const availableAmount = Math.max(
            0,
            Math.round((outstandingAmount - pendingAmount) * 100) / 100
        );

        if (settlementAmount > availableAmount) {
            throw Object.assign(
                new Error(
                    `The maximum amount currently available for repayment is GH₵${availableAmount.toFixed(2)}.`
                ),
                { statusCode: 400 }
            );
        }

        const [saleRows] = await connection.query(`
            SELECT sale_id
            FROM sales
            WHERE sale_id = ?
              AND business_id = ?
              AND branch_id <=> ?
              AND sale_status <> 'Cancelled'
            LIMIT 1
            FOR UPDATE
        `, [
            request.sale_id,
            businessId,
            branchId
        ]);

        if (!saleRows.length) {
            throw Object.assign(
                new Error("The associated sale could not be found or has been cancelled."),
                { statusCode: 404 }
            );
        }

        const paymentStatus =
            settlementMethod === "Mobile Money"
                ? "Pending"
                : "Paid";

        const [paymentResult] = await connection.query(`
            INSERT INTO payments (
                business_id,
                branch_id,
                sale_id,
                credit_request_id,
                payment_method,
                amount,
                change_given,
                transaction_ref,
                payment_status,
                paid_at
            )
            VALUES (?, ?, ?, ?, ?, ?, 0.00, NULL, ?,
                CASE WHEN ? = 'Paid' THEN CURRENT_TIMESTAMP ELSE NULL END
            )
        `, [
            businessId,
            branchId,
            request.sale_id,
            requestId,
            settlementMethod,
            settlementAmount,
            paymentStatus,
            paymentStatus
        ]);

        const paymentId = paymentResult.insertId;

        if (settlementMethod === "Mobile Money") {
            await connection.commit();
            connection.release();
            connection = null;

            let result;

            try {
                result = await initiateCreditMobileMoneyPayment({
                    paymentId,
                    requestId,
                    businessId,
                    branchId,
                    saleId: request.sale_id,
                    network,
                    phone,
                    email
                });
            } catch (initiationError) {
                console.error(
                    "Credit Mobile Money initiation error:",
                    initiationError
                );

                result = {
                    success: false,
                    message: "Mobile Money initiation failed. Please try again."
                };
            }

            if (!result?.success) {
                if (result?.definitiveFailure) {
                    await db.query(`
                        UPDATE payments
                        SET payment_status = 'Failed'
                        WHERE payment_id = ?
                        AND credit_request_id = ?
                        AND business_id = ?
                        AND branch_id <=> ?
                        AND payment_status = 'Pending'
                    `, [
                        paymentId,
                        requestId,
                        businessId,
                        branchId
                    ]);
                }

                return res.status(result?.uncertain ? 202 : 400).json({
                    success: false,
                    pending: Boolean(result?.uncertain),
                    reference: result?.reference || null,
                    message: result?.message ||
                        "Unable to confirm the Mobile Money request."
                });
            }

            return res.json({
                success: true,
                pending: true,
                message: result.message ||
                    "Mobile Money request sent. Awaiting customer confirmation.",
                payment: {
                    payment_id: paymentId,
                    reference: result.reference,
                    amount: settlementAmount,
                    payment_status: "Pending"
                }
            });
        }

        const newConfirmedAmount = Math.round(
            (confirmedAmount + settlementAmount) * 100
        ) / 100;

        const newOutstanding = Math.max(
            0,
            Math.round((approvedAmount - newConfirmedAmount) * 100) / 100
        );

        const newStatus =
            newOutstanding <= 0
                ? "Settled"
                : "Partially Settled";

        await connection.query(`
            UPDATE sale_credit_requests
            SET
                settled_amount = ?,
                settled_by = ?,
                settled_at = CASE
                    WHEN ? = 'Settled' THEN CURRENT_TIMESTAMP
                    ELSE settled_at
                END,
                settlement_method = ?,
                settlement_note = ?,
                status = ?
            WHERE request_id = ?
              AND business_id = ?
              AND branch_id <=> ?
        `, [
            newConfirmedAmount,
            settledBy,
            newStatus,
            settlementMethod,
            settlementNote || null,
            newStatus,
            requestId,
            businessId,
            branchId
        ]);

        const [salePaymentTotals] = await connection.query(`
            SELECT COALESCE(SUM(
                CASE
                    WHEN payment_status = 'Paid'
                    THEN GREATEST(amount - COALESCE(change_given, 0), 0)
                    ELSE 0
                END
            ), 0) AS total_paid
            FROM payments
            WHERE sale_id = ?
              AND business_id = ?
              AND branch_id <=> ?
        `, [
            request.sale_id,
            businessId,
            branchId
        ]);

        await connection.query(`
            UPDATE sales
            SET amount_paid = ?
            WHERE sale_id = ?
              AND business_id = ?
              AND branch_id <=> ?
        `, [
            salePaymentTotals[0].total_paid,
            request.sale_id,
            businessId,
            branchId
        ]);

        await connection.commit();

        return res.json({
            success: true,
            message: newStatus === "Settled"
                ? "The credit has been fully repaid."
                : "Partial repayment received successfully.",
            settlement: {
                request_id: requestId,
                sale_id: request.sale_id,
                payment_id: paymentId,
                settled_amount: newConfirmedAmount,
                repayment_amount: settlementAmount,
                outstanding_amount: newOutstanding,
                settlement_method: settlementMethod,
                status: newStatus
            }
        });

    } catch (error) {
        if (connection) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error(
                    "Credit repayment rollback error:",
                    rollbackError
                );
            }
        }

        console.error("Credit repayment error:", error);

        return res.status(error.statusCode || 500).json({
            success: false,
            message: error.message ||
                "Unable to process credit repayment."
        });

    } finally {
        if (connection) {
            connection.release();
        }
    }
}




module.exports = {
    getCreditRequests,
    approveCreditRequest,
    rejectCreditRequest,
    settleCreditRequest
};