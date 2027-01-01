const express = require("express");
const bcrypt = require("bcrypt");
const crypto = require("crypto");
const pool = require("../db/connection");
const requireAuth = require("../middleware/auth");

const { sendEmail } = require("../utils/email");

const router = express.Router();



function generateSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

function hashSessionToken(token) {
  return crypto
    .createHash("sha256")
    .update(token)
    .digest("hex");
}

router.post("/create", async (req, res) => {
  const connection = await pool.getConnection();

  try {
    const { email, userId, password } = req.body;

    if (!email || !userId || !password) {
      connection.release();

      return res.status(400).json({
        error: "Email, User ID, and password are required."
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const normalizedUserId = userId.trim();

    if (!normalizedEmail || !normalizedUserId || password.length < 8) {
      connection.release();

      return res.status(400).json({
        error:
          "Please provide valid account information. Password must be at least 8 characters."
      });
    }

    await connection.beginTransaction();

    const [existingUsers] = await connection.query(
      `SELECT id, email, user_id
       FROM users
       WHERE email = ? OR user_id = ?
       LIMIT 1`,
      [normalizedEmail, normalizedUserId]
    );

    if (existingUsers.length > 0) {
      await connection.rollback();
      connection.release();

      if (existingUsers[0].email === normalizedEmail) {
        return res.status(409).json({
          error: "An account with that email already exists."
        });
      }

      if (existingUsers[0].user_id === normalizedUserId) {
        return res.status(409).json({
          error: "That User ID is already in use."
        });
      }
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const [result] = await connection.query(
      `INSERT INTO users
        (email, user_id, password_hash)
       VALUES (?, ?, ?)`,
      [
        normalizedEmail,
        normalizedUserId,
        passwordHash
      ]
    );

    const newUserId = result.insertId;

    const confirmationToken = crypto.randomBytes(32).toString("hex");

    const confirmationTokenHash = crypto
      .createHash("sha256")
      .update(confirmationToken)
      .digest("hex");

    const expiresAt = new Date(
      Date.now() + 1000 * 60 * 60
    );

    await connection.query(
      `INSERT INTO account_confirmation_tokens
        (user_id, token_hash, expires_at)
       VALUES (?, ?, ?)`,
      [
        newUserId,
        confirmationTokenHash,
        expiresAt
      ]
    );

    const confirmationUrl =
      `${process.env.FRONTEND_URL}/confirm-account?token=${encodeURIComponent(
        confirmationToken
      )}`;

    console.log("CONFIRMATION EMAIL:", {
      userId: newUserId,
      email: normalizedEmail,
      tokenLength: confirmationToken.length,
      tokenHash: confirmationTokenHash
    });

    await sendEmail({
      to: normalizedEmail,
      subject: "Confirm your Flowers Fill My Heart account",
      text:
        `You have successfully created an account at flowersfillmyheart.com.\n\n` +
        `Please click the link below to continue your subscription purchase.\n\n` +
        `This link expires in 1 hour.\n\n` +
        `${confirmationUrl}`,
      html:
        `<p>You have successfully created an account at flowersfillmyheart.com.</p>` +
        `<p>Please click the link below to continue your subscription purchase.</p>` +
        `<p>This link expires in 1 hour.</p>` +
        `<p><a href="${confirmationUrl}">Confirm My Account</a></p>`
    });

    console.log("CONFIRMATION EMAIL SENT:", normalizedEmail);

    await connection.commit();
    connection.release();

    return res.status(201).json({
      message: "Account created successfully.",
      userId: normalizedUserId
    });

  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error(
        "ACCOUNT CREATION ROLLBACK ERROR:",
        rollbackError
      );
    }

    connection.release();

    if (error.code === "ER_DUP_ENTRY") {
      if (error.message.includes("unique_email")) {
        return res.status(409).json({
          error: "An account with that email already exists."
        });
      }

      if (error.message.includes("unique_user_id")) {
        return res.status(409).json({
          error: "That User ID is already in use."
        });
      }

      return res.status(409).json({
        error: "That account information is already in use."
      });
    }

    console.error("ACCOUNT CREATION ERROR:", error);

    return res.status(500).json({
      error: "Unable to create account."
    });
  }
});

router.get("/confirm-account", async (req, res) => {
  const connection = await pool.getConnection();

  try {
    const { token } = req.query;

    if (!token) {
      connection.release();

      return res.status(400).json({
        error: "Confirmation token is required."
      });
    }

    const tokenHash = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    await connection.beginTransaction();

    const [rows] = await connection.query(
      `SELECT id, user_id, expires_at, confirmed_at
       FROM account_confirmation_tokens
       WHERE token_hash = ?
       LIMIT 1
       FOR UPDATE`,
      [tokenHash]
    );

    if (rows.length === 0) {
      await connection.rollback();
      connection.release();

      return res.status(400).json({
        error: "Invalid confirmation link."
      });
    }

    const confirmationToken = rows[0];

    if (confirmationToken.confirmed_at) {
      await connection.rollback();
      connection.release();

     return res.status(200).json({
       message: "Account confirmed successfully."
     });
    }

    if (new Date(confirmationToken.expires_at) <= new Date()) {
      await connection.rollback();
      connection.release();

      return res.status(400).json({
        error: "This confirmation link has expired.",
        code: "CONFIRMATION_TOKEN_EXPIRED"
     });
    }

    await connection.query(
      `UPDATE users
       SET email_confirmed_at = NOW()
       WHERE id = ?`,
      [confirmationToken.user_id]
    );

    await connection.query(
      `UPDATE account_confirmation_tokens
       SET confirmed_at = NOW()
       WHERE id = ?`,
      [confirmationToken.id]
    );

    await connection.commit();
    connection.release();

    return res.status(200).json({
      message: "Account confirmed successfully."
    });

  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error("ACCOUNT CONFIRMATION ROLLBACK ERROR:", rollbackError);
    }

    connection.release();

    console.error("ACCOUNT CONFIRMATION ERROR:", error);

    return res.status(500).json({
      error: "Unable to confirm account."
    });
  }
});

router.post("/request-confirmation", async (req, res) => {
  const connection = await pool.getConnection();

  try {
    const { token } = req.body;

    if (!token) {
      connection.release();

      return res.status(200).json({
        message:
          "If your confirmation link can be replaced, a new confirmation link has been sent."
      });
    }

    const tokenHash = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    await connection.beginTransaction();

    const [rows] = await connection.query(
      `SELECT
        act.id,
        act.user_id,
        u.email,
        u.email_confirmed_at
       FROM account_confirmation_tokens act
       INNER JOIN users u ON u.id = act.user_id
       WHERE act.token_hash = ?
       LIMIT 1
       FOR UPDATE`,
      [tokenHash]
    );

    if (rows.length === 0) {
      await connection.rollback();
      connection.release();

      return res.status(200).json({
        message:
          "If your confirmation link can be replaced, a new confirmation link has been sent."
      });
    }

    const confirmationToken = rows[0];

    if (confirmationToken.email_confirmed_at) {
      await connection.rollback();
      connection.release();

      return res.status(200).json({
        message:
          "If your confirmation link can be replaced, a new confirmation link has been sent."
      });
    }

    const newConfirmationToken = crypto.randomBytes(32).toString("hex");

    const newConfirmationTokenHash = crypto
      .createHash("sha256")
      .update(newConfirmationToken)
      .digest("hex");

    const expiresAt = new Date(
      Date.now() + 1000 * 60 * 60
    );

    await connection.query(
      `DELETE FROM account_confirmation_tokens
       WHERE id = ?`,
      [confirmationToken.id]
    );

    await connection.query(
      `INSERT INTO account_confirmation_tokens
        (user_id, token_hash, expires_at)
       VALUES (?, ?, ?)`,
      [
        confirmationToken.user_id,
        newConfirmationTokenHash,
        expiresAt
      ]
    );

    const confirmationUrl =
      `${process.env.FRONTEND_URL}/confirm-account?token=${encodeURIComponent(
        newConfirmationToken
      )}`;

    console.log("NEW CONFIRMATION EMAIL:", {
      userId: confirmationToken.user_id,
      email: confirmationToken.email,
      tokenLength: newConfirmationToken.length,
      tokenHash: newConfirmationTokenHash
    });

    await sendEmail({
      to: confirmationToken.email,
      subject: "Confirm your Flowers Fill My Heart account",
      text:
        `You have successfully created an account at flowersfillmyheart.com.\n\n` +
        `Please click the link below to continue your subscription purchase.\n\n` +
        `This link expires in 1 hour.\n\n` +
        `${confirmationUrl}`,
      html:
        `<p>You have successfully created an account at flowersfillmyheart.com.</p>` +
        `<p>Please click the link below to continue your subscription purchase.</p>` +
        `<p>This link expires in 1 hour.</p>` +
        `<p><a href="${confirmationUrl}">Confirm My Account</a></p>`
    });

    console.log(
      "NEW CONFIRMATION EMAIL SENT:",
      confirmationToken.email
    );

    await connection.commit();
    connection.release();

    return res.status(200).json({
      message:
        "If your confirmation link can be replaced, a new confirmation link has been sent."
    });

  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error(
        "REQUEST CONFIRMATION ROLLBACK ERROR:",
        rollbackError
      );
    }

    connection.release();

    console.error("REQUEST CONFIRMATION ERROR:", error);

    return res.status(500).json({
      error: "Unable to request a new confirmation link."
    });
  }
});

router.post("/request-confirmation-by-email", async (req, res) => {
  const connection = await pool.getConnection();

  const genericResponse = {
    message:
      "If an unconfirmed account exists for that email address, a new confirmation link has been sent."
  };

  try {
    const { email } = req.body;

    if (!email) {
      connection.release();
      return res.status(200).json(genericResponse);
    }

    const normalizedEmail = email.trim().toLowerCase();

    if (!normalizedEmail) {
      connection.release();
      return res.status(200).json(genericResponse);
    }

    await connection.beginTransaction();

    const [rows] = await connection.query(
      `SELECT
        id,
        email,
        email_confirmed_at
       FROM users
       WHERE email = ?
       LIMIT 1
       FOR UPDATE`,
      [normalizedEmail]
    );

    if (rows.length === 0) {
      await connection.rollback();
      connection.release();

      return res.status(200).json(genericResponse);
    }

    const user = rows[0];

    if (user.email_confirmed_at) {
      await connection.rollback();
      connection.release();

      return res.status(200).json(genericResponse);
    }

    const newConfirmationToken = crypto.randomBytes(32).toString("hex");

    const newConfirmationTokenHash = crypto
      .createHash("sha256")
      .update(newConfirmationToken)
      .digest("hex");

    const expiresAt = new Date(
      Date.now() + 1000 * 60 * 60
    );

    await connection.query(
      `DELETE FROM account_confirmation_tokens
       WHERE user_id = ?
         AND confirmed_at IS NULL`,
      [user.id]
    );

    await connection.query(
      `INSERT INTO account_confirmation_tokens
        (user_id, token_hash, expires_at)
       VALUES (?, ?, ?)`,
      [
        user.id,
        newConfirmationTokenHash,
        expiresAt
      ]
    );

    const confirmationUrl =
      `${process.env.FRONTEND_URL}/confirm-account?token=${encodeURIComponent(
        newConfirmationToken
      )}`;

    await sendEmail({
      to: user.email,
      subject: "Confirm your Flowers Fill My Heart account",
      text:
        `You have successfully created an account at flowersfillmyheart.com.\n\n` +
        `Please click the link below to continue your subscription purchase.\n\n` +
        `This link expires in 1 hour.\n\n` +
        `${confirmationUrl}`,
      html:
        `<p>You have successfully created an account at flowersfillmyheart.com.</p>` +
        `<p>Please click the link below to continue your subscription purchase.</p>` +
        `<p>This link expires in 1 hour.</p>` +
        `<p><a href="${confirmationUrl}">Confirm My Account</a></p>`
    });

    await connection.commit();
    connection.release();

    return res.status(200).json(genericResponse);

  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error(
        "REQUEST CONFIRMATION BY EMAIL ROLLBACK ERROR:",
        rollbackError
      );
    }

    connection.release();

    console.error(
      "REQUEST CONFIRMATION BY EMAIL ERROR:",
      error
    );

    return res.status(500).json({
      error: "Unable to request a new confirmation link."
    });
  }
});

router.post("/request-password-reset", async (req, res) => {
  const connection = await pool.getConnection();

  try {
    const { email } = req.body;

    const genericResponse = {
      message:
        "If an account exists for that email address, a password reset link has been sent."
    };

    if (!email) {
      connection.release();
      return res.status(200).json(genericResponse);
    }

    const normalizedEmail = email.trim().toLowerCase();

    if (!normalizedEmail) {
      connection.release();
      return res.status(200).json(genericResponse);
    }

    await connection.beginTransaction();

    const [users] = await connection.query(
      `SELECT id, email
       FROM users
       WHERE email = ?
       LIMIT 1
       FOR UPDATE`,
      [normalizedEmail]
    );

    if (users.length === 0) {
      await connection.rollback();
      connection.release();

      return res.status(200).json(genericResponse);
    }

    const user = users[0];



    const resetToken = crypto.randomBytes(32).toString("hex");

    const resetTokenHash = crypto
      .createHash("sha256")
      .update(resetToken)
      .digest("hex");

    const expiresAt = new Date(
      Date.now() + 1000 * 60 * 60
    );

    await connection.query(
      `UPDATE password_reset_tokens
       SET used_at = NOW()
       WHERE user_id = ?
         AND used_at IS NULL`,
      [user.id]
    );

    await connection.query(
      `INSERT INTO password_reset_tokens
        (user_id, token_hash, expires_at)
       VALUES (?, ?, ?)`,
      [
        user.id,
        resetTokenHash,
        expiresAt
      ]
    );

    const resetUrl =
      `https://flowersfillmyheart.com/reset-password?token=${encodeURIComponent(
        resetToken
      )}`;

    await sendEmail({
      to: user.email,
      subject: "Reset your Flowers Fill My Heart password",
      text:
        `You requested a password reset for your Flowers Fill My Heart account.\n\n` +
        `Please click the link below to reset your password.\n\n` +
        `This link expires in 1 hour.\n\n` +
        `${resetUrl}`,
      html:
        `<p>You requested a password reset for your Flowers Fill My Heart account.</p>` +
        `<p>Please click the link below to reset your password.</p>` +
        `<p>This link expires in 1 hour.</p>` +
        `<p><a href="${resetUrl}">Reset My Password</a></p>`
    });

    await connection.commit();
    connection.release();

    return res.status(200).json(genericResponse);

  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error(
        "PASSWORD RESET REQUEST ROLLBACK ERROR:",
        rollbackError
      );
    }

    connection.release();

    console.error("PASSWORD RESET REQUEST ERROR:", error);

    return res.status(500).json({
      error: "Unable to request a password reset."
    });
  }
});

router.post("/reset-password", async (req, res) => {
  const connection = await pool.getConnection();

  try {
    const { token, password } = req.body;

    if (!token || !password) {
      connection.release();

      return res.status(400).json({
        error: "Reset token and new password are required."
      });
    }

    if (password.length < 8) {
      connection.release();

      return res.status(400).json({
        error: "Password must be at least 8 characters."
      });
    }

    const tokenHash = crypto
      .createHash("sha256")
      .update(token)
      .digest("hex");

    await connection.beginTransaction();

    const [rows] = await connection.query(
      `SELECT id, user_id, expires_at, used_at
       FROM password_reset_tokens
       WHERE token_hash = ?
       LIMIT 1
       FOR UPDATE`,
      [tokenHash]
    );

    if (rows.length === 0) {
      await connection.rollback();
      connection.release();

      return res.status(400).json({
        error: "Invalid or expired password reset link."
      });
    }

    const resetToken = rows[0];

    if (resetToken.used_at) {
      await connection.rollback();
      connection.release();

      return res.status(400).json({
        error: "Invalid or expired password reset link."
      });
    }

    if (new Date(resetToken.expires_at) <= new Date()) {
      await connection.rollback();
      connection.release();

      return res.status(400).json({
        error: "Invalid or expired password reset link."
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    await connection.query(
      `UPDATE users
       SET password_hash = ?
       WHERE id = ?`,
      [
        passwordHash,
        resetToken.user_id
      ]
    );

    await connection.query(
      `UPDATE password_reset_tokens
       SET used_at = NOW()
       WHERE id = ?`,
      [resetToken.id]
    );

    await connection.query(
      `DELETE FROM sessions
       WHERE user_id = ?`,
      [resetToken.user_id]
    );

    await connection.commit();
    connection.release();

    return res.status(200).json({
      message: "Password reset successfully."
    });

  } catch (error) {
    try {
      await connection.rollback();
    } catch (rollbackError) {
      console.error(
        "PASSWORD RESET ROLLBACK ERROR:",
        rollbackError
      );
    }

    connection.release();

    console.error("PASSWORD RESET ERROR:", error);

    return res.status(500).json({
      error: "Unable to reset password."
    });
  }
});

router.post("/login", async (req, res) => {
  try {
    const { userId, password } = req.body;

    if (!userId || !password) {
      return res.status(400).json({
        error: "User ID and password are required."
      });
    }

    const normalizedUserId = userId.trim();

    const [users] = await pool.query(
      `SELECT
        id,
        account_number,
        email,
        email_confirmed_at,
        user_id,
        password_hash,
        has_subscription,
        subscription_provider,
        subscription_id,
        subscription_plan,
        subscription_status,
        subscription_start_date,
        subscription_end_date,
        subscription_cancelled_date
       FROM users
       WHERE user_id = ?
       LIMIT 1`,
      [normalizedUserId]
    );

    if (users.length === 0) {
      return res.status(401).json({
        error: "Invalid User ID or password."
      });
    }

    const user = users[0];

    const passwordMatches = await bcrypt.compare(
      password,
      user.password_hash
    );

    if (!passwordMatches) {
      return res.status(401).json({
        error: "Invalid User ID or password."
      });
    }

if (!user.email_confirmed_at) {
  return res.status(403).json({
    error: "Please confirm your email address before continuing.",
    code: "EMAIL_NOT_CONFIRMED"
  });
}

    const sessionToken = generateSessionToken();
    const tokenHash = hashSessionToken(sessionToken);

    const expiresAt = new Date(
      Date.now() + 1000 * 60 * 60 * 24 * 30
    );

    await pool.query(
      `INSERT INTO sessions
        (user_id, token_hash, expires_at)
       VALUES (?, ?, ?)`,
      [
        user.id,
        tokenHash,
        expiresAt
      ]
    );

    return res.status(200).json({
      message: "Login successful.",
      token: sessionToken,
      user: {
        accountNumber: user.account_number,
        email: user.email,
        userId: user.user_id,
        hasSubscription: user.has_subscription,
        subscriptionProvider: user.subscription_provider,
        subscriptionId: user.subscription_id,
        subscriptionPlan: user.subscription_plan,
        subscriptionStatus: user.subscription_status,
        subscriptionStartDate: user.subscription_start_date,
        subscriptionEndDate: user.subscription_end_date,
        subscriptionCancelledDate:
          user.subscription_cancelled_date
      }
    });
  } catch (error) {
    console.error("LOGIN ERROR:", error);

    return res.status(500).json({
      error: "Unable to log in."

   });

  }

  });

  router.post("/logout", async (req, res) => {
  try {
    const authorization = req.headers.authorization;

    if (!authorization || !authorization.startsWith("Bearer ")) {
      return res.status(200).json({
        message: "Logout successful."
      });
    }

    const sessionToken = authorization.slice(7).trim();

    if (!sessionToken) {
      return res.status(200).json({
        message: "Logout successful."
      });
    }

    const tokenHash = hashSessionToken(sessionToken);

    await pool.query(
      `DELETE FROM sessions
       WHERE token_hash = ?`,
      [tokenHash]
    );

    return res.status(200).json({
      message: "Logout successful."
    });

  } catch (error) {
    console.error("LOGOUT ERROR:", error);

    return res.status(500).json({
      error: "Unable to log out."
    });
  }
});

router.get("/me", requireAuth, async (req, res) => {

  try {
    const [users] = await pool.query(
      `SELECT
         account_number,
         email,
         email_confirmed_at,
         user_id,
         has_subscription,
         subscription_provider,
         subscription_id,
         subscription_plan,
         subscription_status,
         subscription_start_date,
         subscription_end_date,
         subscription_cancelled_date,
         (
           SELECT MAX(pag.expires_at)
           FROM premium_access_grants pag
           WHERE pag.user_id = users.id
             AND pag.starts_at <= UTC_TIMESTAMP(3)
             AND pag.expires_at > UTC_TIMESTAMP(3)
         ) AS promotional_access_expires_at
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [req.user.id]
    );

    if (users.length === 0) {
      return res.status(404).json({
        error: "Account not found."
      });
    }

    const user = users[0];

    const [giftCodeRedemptions] = await pool.query(
      `SELECT
         DATE_FORMAT(
           r.redeemed_at,
           '%Y-%m-%dT%H:%i:%s.%fZ'
         ) AS redeemedAt,
         DATE_FORMAT(
           pag.starts_at,
           '%Y-%m-%dT%H:%i:%s.%fZ'
         ) AS startsAt,
         DATE_FORMAT(
           pag.expires_at,
           '%Y-%m-%dT%H:%i:%s.%fZ'
         ) AS expiresAt,
         pc.duration_days AS durationDays
       FROM promo_code_redemptions r
       JOIN promo_codes pc
         ON pc.id = r.promo_code_id
       JOIN premium_access_grants pag
         ON pag.promo_code_redemption_id = r.id
       WHERE r.user_id = ?
       ORDER BY r.redeemed_at DESC, r.id DESC`,
      [req.user.id]
    );
    return res.status(200).json({
      user: {
        accountNumber: user.account_number,
        email: user.email,
        emailConfirmedAt: user.email_confirmed_at,
        userId: user.user_id,
        hasSubscription: user.has_subscription,
        subscriptionProvider: user.subscription_provider,
        subscriptionId: user.subscription_id,
        subscriptionPlan: user.subscription_plan,
        subscriptionStatus: user.subscription_status,
        subscriptionStartDate: user.subscription_start_date,
        subscriptionEndDate: user.subscription_end_date,
        subscriptionCancelledDate:
          user.subscription_cancelled_date,
        hasPromotionalAccess: Boolean(
          user.promotional_access_expires_at
        ),
        promotionalAccessExpiresAt:
          user.promotional_access_expires_at,
        giftCodeRedemptions

      }
    });
  } catch (error) {
    console.error("ACCOUNT STATE ERROR:", error);

    return res.status(500).json({
      error: "Unable to retrieve account information."
    });
  }
});

router.get("/promotion", async (req, res) => {
  try {
    const [promotions] = await pool.query(
      `SELECT
         promotion_key,
         name,
         marketing_message,
         timezone_name,
         starts_at,
         ends_at,
         duration_days,
         CASE
           WHEN starts_at <= UTC_TIMESTAMP(3)
             AND ends_at > UTC_TIMESTAMP(3)
           THEN 1
           ELSE 0
         END AS is_available
       FROM promotions
       WHERE is_active = 1
         AND ends_at > UTC_TIMESTAMP(3)
       ORDER BY starts_at ASC
       LIMIT 1`
    );

    if (promotions.length === 0) {
      return res.status(200).json({ promotion: null });
    }

    const promotion = promotions[0];

    return res.status(200).json({
      promotion: {
        promotionKey: promotion.promotion_key,
        name: promotion.name,
        marketingMessage: promotion.marketing_message,
        timezone: promotion.timezone_name,
        startsAt: promotion.starts_at,
        endsAt: promotion.ends_at,
        durationDays: promotion.duration_days,
        isAvailable: Boolean(promotion.is_available)
      }
    });
  } catch (error) {
    console.error("PROMOTION LOOKUP ERROR:", error);

    return res.status(500).json({
      error: "Unable to retrieve promotion information."
    });
  }
});

router.post("/promotion/activate", requireAuth, async (req, res) => {
  const connection = await pool.getConnection();
  let transactionStarted = false;

  try {
    await connection.beginTransaction();
    transactionStarted = true;

    const [users] = await connection.query(
      `SELECT id, email_confirmed_at
       FROM users
       WHERE id = ?
       LIMIT 1
       FOR UPDATE`,
      [req.user.id]
    );

    if (users.length === 0) {
      await connection.rollback();
      transactionStarted = false;
      connection.release();

      return res.status(404).json({
        error: "Account not found."
      });
    }

    if (!users[0].email_confirmed_at) {
      await connection.rollback();
      transactionStarted = false;
      connection.release();

      return res.status(403).json({
        error: "Please confirm your email address before activating this offer.",
        code: "EMAIL_NOT_CONFIRMED"
      });
    }

    const [promotions] = await connection.query(
      `SELECT id, duration_days
       FROM promotions
       WHERE promotion_key = ?
         AND is_active = 1
         AND starts_at <= UTC_TIMESTAMP(3)
         AND ends_at > UTC_TIMESTAMP(3)
       LIMIT 1
       FOR UPDATE`,
      ["black-friday-christmas-2026"]
    );

    if (promotions.length === 0) {
      await connection.rollback();
      transactionStarted = false;
      connection.release();

      return res.status(409).json({
        error: "This promotion is not currently available."
      });
    }

    const [existingClaims] = await connection.query(
      `SELECT id
       FROM public_promotion_claims
       WHERE user_id = ?
       LIMIT 1`,
      [req.user.id]
    );

    if (existingClaims.length > 0) {
      await connection.rollback();
      transactionStarted = false;
      connection.release();

      return res.status(409).json({
        error: "This account has already claimed a public promotion.",
        code: "PUBLIC_PROMOTION_ALREADY_CLAIMED"
      });
    }

    const promotion = promotions[0];

    const [claimResult] = await connection.query(
      `INSERT INTO public_promotion_claims
        (promotion_id, user_id, claimed_at)
       VALUES (?, ?, UTC_TIMESTAMP(3))`,
      [promotion.id, req.user.id]
    );

    const [grantResult] = await connection.query(
      `INSERT INTO premium_access_grants
        (user_id, public_claim_id, starts_at, expires_at, created_at)
       VALUES (
         ?, ?,
         UTC_TIMESTAMP(3),
         DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? DAY),
         UTC_TIMESTAMP(3)
       )`,
      [
        req.user.id,
        claimResult.insertId,
        promotion.duration_days
      ]
    );

    const [grants] = await connection.query(
      `SELECT DATE_FORMAT(
         expires_at,
         '%Y-%m-%dT%H:%i:%s.%fZ'
       ) AS expires_at_utc
       FROM premium_access_grants
       WHERE id = ?
       LIMIT 1`,
      [grantResult.insertId]
    );

    await connection.commit();
    transactionStarted = false;
    connection.release();

    return res.status(200).json({
      message: "Your free Premium access has been activated.",
      hasPromotionalAccess: true,
      promotionalAccessExpiresAt: grants[0].expires_at_utc
    });

  } catch (error) {
    if (transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error("PROMOTION ACTIVATION ROLLBACK ERROR:", rollbackError);
      }
    }

    connection.release();

    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        error: "This account has already claimed a public promotion.",
        code: "PUBLIC_PROMOTION_ALREADY_CLAIMED"
      });
    }

    console.error("PROMOTION ACTIVATION ERROR:", error);

    return res.status(500).json({
      error: "Unable to activate this promotion."
    });
  }
});


router.post("/gift-code/redeem", requireAuth, async (req, res) => {
  const suppliedCode = req.body && req.body.code;

  if (
    typeof suppliedCode !== "string" ||
    suppliedCode.trim().length < 8 ||
    suppliedCode.trim().length > 80
  ) {
    return res.status(400).json({
      error: "Please enter a valid gift code."
    });
  }

  const normalizedCode = suppliedCode.trim().toUpperCase();
  const codeHash = crypto
    .createHash("sha256")
    .update(normalizedCode, "utf8")
    .digest("hex");

  const connection = await pool.getConnection();
  let transactionStarted = false;

  try {
    await connection.beginTransaction();
    transactionStarted = true;

    const [users] = await connection.query(
      `SELECT id, email_confirmed_at
       FROM users
       WHERE id = ?
       LIMIT 1
       FOR UPDATE`,
      [req.user.id]
    );

    if (users.length === 0) {
      const error = new Error("Account not found.");
      error.status = 404;
      throw error;
    }

    if (!users[0].email_confirmed_at) {
      const error = new Error(
        "Please confirm your email address before redeeming a gift code."
      );
      error.status = 403;
      error.code = "EMAIL_NOT_CONFIRMED";
      throw error;
    }

    const [codes] = await connection.query(
      `SELECT
         id,
         duration_days,
         is_active,
         (valid_from <= UTC_TIMESTAMP(3)) AS has_started,
         (valid_until > UTC_TIMESTAMP(3)) AS not_expired
       FROM promo_codes
       WHERE code_hash = ?
       LIMIT 1
       FOR UPDATE`,
      [codeHash]
    );

    if (codes.length === 0) {
      const error = new Error("This gift code is not valid.");
      error.status = 404;
      throw error;
    }

    const giftCode = codes[0];

    if (
      !giftCode.is_active ||
      !giftCode.has_started ||
      !giftCode.not_expired
    ) {
      const error = new Error(
        "This gift code is not currently available."
      );
      error.status = 409;
      throw error;
    }

    const [existingRedemptions] = await connection.query(
      `SELECT id
       FROM promo_code_redemptions
       WHERE promo_code_id = ?
       LIMIT 1`,
      [giftCode.id]
    );

    if (existingRedemptions.length > 0) {
      const error = new Error(
        "This gift code has already been redeemed."
      );
      error.status = 409;
      error.code = "GIFT_CODE_ALREADY_REDEEMED";
      throw error;
    }

    const [redemptionResult] = await connection.query(
      `INSERT INTO promo_code_redemptions
        (promo_code_id, user_id, redeemed_at)
       VALUES (?, ?, UTC_TIMESTAMP(3))`,
      [giftCode.id, req.user.id]
    );

    const [grantResult] = await connection.query(
      `INSERT INTO premium_access_grants
        (user_id, promo_code_redemption_id, starts_at, expires_at, created_at)
       VALUES (
         ?, ?,
         UTC_TIMESTAMP(3),
         DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? DAY),
         UTC_TIMESTAMP(3)
       )`,
      [
        req.user.id,
        redemptionResult.insertId,
        giftCode.duration_days
      ]
    );

    const [grants] = await connection.query(
      `SELECT DATE_FORMAT(
         expires_at,
         '%Y-%m-%dT%H:%i:%s.%fZ'
       ) AS expires_at_utc
       FROM premium_access_grants
       WHERE id = ?
       LIMIT 1`,
      [grantResult.insertId]
    );

    await connection.commit();
    transactionStarted = false;
    connection.release();

    return res.status(200).json({
      message: "Your gift Premium access has been activated.",
      hasPromotionalAccess: true,
      promotionalAccessExpiresAt: grants[0].expires_at_utc
    });

  } catch (error) {
    if (transactionStarted) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error(
          "GIFT CODE REDEMPTION ROLLBACK ERROR:",
          rollbackError
        );
      }
    }

    connection.release();

    if (error.status) {
      return res.status(error.status).json({
        error: error.message,
        ...(error.code ? { code: error.code } : {})
      });
    }

    if (error.code === "ER_DUP_ENTRY") {
      return res.status(409).json({
        error: "This gift code has already been redeemed.",
        code: "GIFT_CODE_ALREADY_REDEEMED"
      });
    }

    console.error("GIFT CODE REDEMPTION ERROR:", error);

    return res.status(500).json({
      error: "Unable to redeem this gift code."
    });
  }
});

module.exports = router;
