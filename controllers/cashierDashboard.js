
"use strict";

// =========================================
// MARKETFLOW - CASHIER DASHBOARD CONTROLLER
// =========================================

const db = require("../Database/db");


// =========================================
// HELPERS
// =========================================

function getDateKey(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");

    return `${year}-${month}-${day}`;
}


function buildLastSevenDays(rows) {
    const salesByDate = new Map(
        rows.map(row => [
            String(row.saleDate).slice(0, 10),
            {
                totalSales: Number(row.totalSales) || 0,
                transactions: Number(row.transactions) || 0
            }
        ])
    );

    const days = [];

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    for (let offset = 6; offset >= 0; offset--) {
        const date = new Date(today);
        date.setDate(today.getDate() - offset);

        const dateKey = getDateKey(date);
        const values = salesByDate.get(dateKey) || {
            totalSales: 0,
            transactions: 0
        };

        days.push({
            saleDate: dateKey,
            totalSales: values.totalSales,
            transactions: values.transactions
        });
    }

    return days;
}


function buildTwentyFourHours(rows) {
    const hours = new Map(
        rows.map(row => [
            Number(row.saleHour),
            {
                totalSales: Number(row.totalSales) || 0,
                transactions: Number(row.transactions) || 0
            }
        ])
    );

    return Array.from({ length: 24 }, (_, hour) => {
        const values = hours.get(hour) || {
            totalSales: 0,
            transactions: 0
        };

        return {
            saleHour: hour,
            totalSales: values.totalSales,
            transactions: values.transactions
        };
    });
}


// =========================================
// CASHIER DASHBOARD
// =========================================

const getCashierDashboard = async (req, res) => {
    try {

        // -----------------------------------------
        // 1. AUTHENTICATION
        // -----------------------------------------

        const user = req.session?.user;

        if (!user) {
            return res.redirect("/login");
        }

        const cashierId = Number(user.id ?? user.UserID);
        const businessId = Number(user.business_id);
        const branchId = user.branch_id ?? null;

        if (
            !Number.isInteger(cashierId) ||
            cashierId <= 0 ||
            !Number.isInteger(businessId) ||
            businessId <= 0
        ) {
            return res.status(401).send(
                "Your account information is incomplete. Please log in again."
            );
        }


        // -----------------------------------------
        // 2. TODAY'S SALES SUMMARY
        // Revenue is based on completed sales,
        // not payment tender amounts.
        // -----------------------------------------

        const [todaySummaryRows] = await db.query(`
            SELECT
                COALESCE(SUM(s.GrandTotal), 0) AS totalSales,
                COUNT(*) AS transactionCount
            FROM sales s
            WHERE s.cashier_id = ?
              AND s.business_id = ?
              AND s.branch_id <=> ?
              AND s.sale_status = 'Completed'
              AND s.created_at >= CURDATE()
              AND s.created_at < CURDATE() + INTERVAL 1 DAY
        `, [
            cashierId,
            businessId,
            branchId
        ]);

        const todaySummary = todaySummaryRows[0] || {};


        // -----------------------------------------
        // 3. TODAY'S ITEMS SOLD
        // -----------------------------------------

        const [itemsSummaryRows] = await db.query(`
            SELECT
                COALESCE(SUM(si.quantity), 0) AS itemsSold
            FROM sales_item si
            INNER JOIN sales s
                ON s.sale_id = si.sale_id
               AND s.business_id = si.business_id
               AND s.branch_id <=> si.branch_id
            WHERE s.cashier_id = ?
              AND s.business_id = ?
              AND s.branch_id <=> ?
              AND s.sale_status = 'Completed'
              AND s.created_at >= CURDATE()
              AND s.created_at < CURDATE() + INTERVAL 1 DAY
        `, [
            cashierId,
            businessId,
            branchId
        ]);


        // -----------------------------------------
        // 4. PAYMENT METHODS
        //
        // Use actual Paid payment records.
        // Subtract change so overpayment is not
        // counted as business revenue.
        // -----------------------------------------

        const [paymentSummary] = await db.query(`
            SELECT
                p.payment_method,
                COALESCE(
                    SUM(
                        GREATEST(
                            p.amount - COALESCE(p.change_given, 0),
                            0
                        )
                    ),
                    0
                ) AS amount,
                COUNT(*) AS transactions
            FROM payments p
            INNER JOIN sales s
                ON s.sale_id = p.sale_id
               AND s.business_id = p.business_id
               AND s.branch_id <=> p.branch_id
            WHERE s.cashier_id = ?
              AND s.business_id = ?
              AND s.branch_id <=> ?
              AND p.business_id = ?
              AND p.branch_id <=> ?
              AND p.payment_status = 'Paid'
              AND p.paid_at >= CURDATE()
              AND p.paid_at < CURDATE() + INTERVAL 1 DAY
            GROUP BY p.payment_method
            ORDER BY amount DESC
        `, [
            cashierId,
            businessId,
            branchId,
            businessId,
            branchId
        ]);


        // -----------------------------------------
        // 5. PAYMENT METHOD TOTALS
        // -----------------------------------------

        const paymentMethods = {
            Cash: 0,
            "Mobile Money": 0,
            Card: 0,
            "Bank Transfer": 0
        };

        paymentSummary.forEach(payment => {
            const method = payment.payment_method;

            if (
                Object.prototype.hasOwnProperty.call(
                    paymentMethods,
                    method
                )
            ) {
                paymentMethods[method] =
                    Number(payment.amount) || 0;
            }
        });

        const paymentTotal = Object.values(
            paymentMethods
        ).reduce(
            (total, amount) => total + amount,
            0
        );


        // -----------------------------------------
        // 6. LAST SEVEN DAYS SALES TREND
        // -----------------------------------------

        const [salesTrendRows] = await db.query(
                `
                    SELECT
                        DATE_FORMAT(s.created_at, '%Y-%m-%d') AS saleDate,
                        COALESCE(SUM(s.GrandTotal), 0) AS totalSales,
                        COUNT(*) AS transactions
                    FROM sales s
                    WHERE s.cashier_id = ?
                    AND s.business_id = ?
                    AND s.branch_id <=> ?
                    AND s.sale_status = 'Completed'
                    AND s.created_at >= CURDATE() - INTERVAL 6 DAY
                    AND s.created_at < CURDATE() + INTERVAL 1 DAY
                    GROUP BY DATE_FORMAT(s.created_at, '%Y-%m-%d')
                    ORDER BY DATE_FORMAT(s.created_at, '%Y-%m-%d') ASC
                `,
                [cashierId, businessId, branchId]
            );

        const salesTrend =
            buildLastSevenDays(salesTrendRows);


        // -----------------------------------------
        // 7. TOP SELLING PRODUCTS TODAY
        // -----------------------------------------

        const [topProducts] = await db.query(`
            SELECT
                si.product_id,
                si.product_name,
                COALESCE(SUM(si.quantity), 0) AS quantitySold,
                COALESCE(SUM(si.total_price), 0) AS revenue
            FROM sales_item si
            INNER JOIN sales s
                ON s.sale_id = si.sale_id
               AND s.business_id = si.business_id
               AND s.branch_id <=> si.branch_id
            WHERE s.cashier_id = ?
              AND s.business_id = ?
              AND s.branch_id <=> ?
              AND s.sale_status = 'Completed'
              AND s.created_at >= CURDATE()
              AND s.created_at < CURDATE() + INTERVAL 1 DAY
            GROUP BY
                si.product_id,
                si.product_name
            ORDER BY quantitySold DESC
            LIMIT 5
        `, [
            cashierId,
            businessId,
            branchId
        ]);


        // -----------------------------------------
        // 8. RECENT TRANSACTIONS
        // -----------------------------------------

        const [recentTransactions] = await db.query(`
            SELECT
                s.sale_id,
                s.invoice_number,
                s.GrandTotal,
                s.amount_paid,
                s.change_given,
                s.payment_method,
                s.sale_status,
                s.created_at,
                COALESCE(
                    c.customer_name,
                    'Walk-in Customer'
                ) AS customer_name
            FROM sales s
            LEFT JOIN customers c
                ON c.customer_id = s.customer_id
               AND c.business_id = s.business_id
               AND (
                    c.branch_id IS NULL
                    OR c.branch_id = s.branch_id
               )
            WHERE s.cashier_id = ?
              AND s.business_id = ?
              AND s.branch_id <=> ?
            ORDER BY s.created_at DESC
            LIMIT 10
        `, [
            cashierId,
            businessId,
            branchId
        ]);


        // -----------------------------------------
        // 9. LOW STOCK PRODUCTS
        // Product visibility includes branch and
        // business-wide products. Stock is branch
        // specific, matching the POS stock checks.
        // -----------------------------------------

        const [lowStock] = await db.query(`
            SELECT
                p.product_id,
                p.product_name,
                COALESCE(
                    SUM(st.quantity_available),
                    0
                ) AS quantity_available
            FROM products p
            LEFT JOIN stock st
                ON st.product_id = p.product_id
               AND st.business_id = p.business_id
               AND st.branch_id <=> ?
            WHERE p.business_id = ?
              AND (
                    p.branch_id IS NULL
                    OR p.branch_id = ?
              )
            GROUP BY
                p.product_id,
                p.product_name
            HAVING quantity_available <= 5
            ORDER BY quantity_available ASC
            LIMIT 5
        `, [
            branchId,
            businessId,
            branchId
        ]);


        // -----------------------------------------
        // 10. EXPIRING STOCK
        // -----------------------------------------

        const [expiringStock] = await db.query(`
            SELECT
                st.stock_id,
                p.product_name,
                st.batch_number,
                st.quantity_available,
                st.expiry_date,
                DATEDIFF(
                    st.expiry_date,
                    CURDATE()
                ) AS days_remaining
            FROM stock st
            INNER JOIN products p
                ON p.product_id = st.product_id
               AND p.business_id = st.business_id
            WHERE st.business_id = ?
              AND st.branch_id <=> ?
              AND (
                    p.branch_id IS NULL
                    OR p.branch_id = ?
              )
              AND st.quantity_available > 0
              AND st.expiry_date IS NOT NULL
              AND st.expiry_date >= CURDATE()
              AND st.expiry_date <= CURDATE() + INTERVAL 30 DAY
            ORDER BY st.expiry_date ASC
            LIMIT 5
        `, [
            businessId,
            branchId,
            branchId
        ]);


        // -----------------------------------------
        // 11. PENDING PAYMENTS
        // One row per sale, even when it has
        // multiple payment records.
        // -----------------------------------------

        const [pendingPayments] = await db.query(`
            SELECT
                s.sale_id,
                s.invoice_number,
                s.GrandTotal,
                s.amount_paid,
                s.payment_method,
                s.sale_status,
                s.created_at,

                (
                    SELECT p.payment_status
                    FROM payments p
                    WHERE p.sale_id = s.sale_id
                      AND p.business_id = s.business_id
                      AND p.branch_id <=> s.branch_id
                      AND p.payment_status = 'Pending'
                    ORDER BY p.payment_id ASC
                    LIMIT 1
                ) AS payment_status,

                (
                    SELECT p.transaction_ref
                    FROM payments p
                    WHERE p.sale_id = s.sale_id
                      AND p.business_id = s.business_id
                      AND p.branch_id <=> s.branch_id
                      AND p.payment_status = 'Pending'
                    ORDER BY p.payment_id ASC
                    LIMIT 1
                ) AS transaction_ref

            FROM sales s
            WHERE s.cashier_id = ?
              AND s.business_id = ?
              AND s.branch_id <=> ?
              AND (
                    s.sale_status = 'Pending'
                    OR EXISTS (
                        SELECT 1
                        FROM payments p
                        WHERE p.sale_id = s.sale_id
                          AND p.business_id = s.business_id
                          AND p.branch_id <=> s.branch_id
                          AND p.payment_status = 'Pending'
                    )
              )
            ORDER BY s.created_at DESC
            LIMIT 5
        `, [
            cashierId,
            businessId,
            branchId
        ]);


        // -----------------------------------------
        // 12. TODAY'S 24-HOUR SALES TREND
        // -----------------------------------------

        const [todaySalesTrendRows] = await db.query(`
            SELECT
                HOUR(s.created_at) AS saleHour,
                COALESCE(SUM(s.GrandTotal), 0) AS totalSales,
                COUNT(*) AS transactions
            FROM sales s
            WHERE s.cashier_id = ?
              AND s.business_id = ?
              AND s.branch_id <=> ?
              AND s.sale_status = 'Completed'
              AND s.created_at >= CURDATE()
              AND s.created_at < CURDATE() + INTERVAL 1 DAY
            GROUP BY HOUR(s.created_at)
            ORDER BY saleHour ASC
        `, [
            cashierId,
            businessId,
            branchId
        ]);

        const todaySalesTrend =
            buildTwentyFourHours(todaySalesTrendRows);


        // -----------------------------------------
        // 13. CASHIER INFORMATION
        // -----------------------------------------

        const cashier = {
            id: cashierId,
            name: user.name || "",
            email: user.email || "",
            role: user.RoleName || "",
            businessName: user.Business_name || ""
        };


        // -----------------------------------------
        // 14. RENDER DASHBOARD
        // -----------------------------------------

        return res.render("cashier-dashboard", {
            cashier,

            today: new Date(),

            totalSales:
                Number(todaySummary.totalSales) || 0,

            transactionCount:
                Number(todaySummary.transactionCount) || 0,

            itemsSold:
                Number(itemsSummaryRows[0]?.itemsSold) || 0,

            paymentSummary,
            paymentMethods,
            paymentTotal,

            // Useful direct KPI values
            cashSales: paymentMethods.Cash,
            mobileMoneySales: paymentMethods["Mobile Money"],
            cardSales: paymentMethods.Card,
            bankTransferSales: paymentMethods["Bank Transfer"],

            salesTrend,
            salesTrendJSON: JSON.stringify(salesTrend),

            todaySalesTrend,
            todaySalesTrendJSON:
                JSON.stringify(todaySalesTrend),

            topProducts,
            recentTransactions,
            lowStock,
            expiringStock,
            pendingPayments
        });

    } catch (error) {
        console.error(
            "Cashier Dashboard Error:",
            error
        );

        return res.status(500).send(
            "Unable to load cashier dashboard."
        );
    }
};


// =========================================
// EXPORT
// =========================================

module.exports = {
    getCashierDashboard
};
