import { randomUUID } from "node:crypto";

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({
      error: "Method not allowed"
    });
  }

  let stage = "starting";

  try {
    const {
      BOT_TOKEN,
      CHANNEL_ID,
      SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY
    } = process.env;

    // STEP 1: Check environment variables
    stage = "environment";

    if (
      !BOT_TOKEN ||
      !CHANNEL_ID ||
      !SUPABASE_URL ||
      !SUPABASE_SERVICE_ROLE_KEY
    ) {
      throw new Error("Missing required environment variables");
    }

    // STEP 2: Normalize Supabase URL
    stage = "supabase_url";

    let cleanUrl = SUPABASE_URL.trim();

    if (!/^https?:\/\//i.test(cleanUrl)) {
      cleanUrl = "https://" + cleanUrl;
    }

    cleanUrl = cleanUrl.replace(/\/+$/, "");

    const parsedUrl = new URL(cleanUrl);

    if (parsedUrl.protocol !== "https:") {
      throw new Error("Supabase URL must use HTTPS");
    }

    const supabaseUrl = parsedUrl.origin;

    // STEP 3: Visitor information
    const visitorId = randomUUID();

    const fbp = req.body?.fbp || null;
    const fbc = req.body?.fbc || null;

    const ip =
      req.headers["x-forwarded-for"]
        ?.split(",")[0]
        ?.trim() || null;

    const userAgent =
      req.headers["user-agent"] || null;

    // STEP 4: Create Telegram invite
    stage = "telegram";

    const telegramResponse = await fetch(
      `https://api.telegram.org/bot${BOT_TOKEN}/createChatInviteLink`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          chat_id: CHANNEL_ID,
          creates_join_request: true
        })
      }
    );

    const telegramData = await telegramResponse.json();

    if (!telegramResponse.ok || !telegramData.ok) {
      console.error("Telegram API error:", telegramData);

      return res.status(502).json({
        success: false,
        error: "Telegram invite creation failed"
      });
    }

    const inviteLink = telegramData.result.invite_link;

    // STEP 5: Save visitor in Supabase
    stage = "supabase_insert";

    const supabaseResponse = await fetch(
      `${supabaseUrl}/rest/v1/telegram_visitors`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": SUPABASE_SERVICE_ROLE_KEY,
          "Authorization": `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          "Prefer": "return=minimal"
        },
        body: JSON.stringify({
          visitor_id: visitorId,
          invite_link: inviteLink,
          fbp: fbp,
          fbc: fbc,
          ip_address: ip,
          user_agent: userAgent
        })
      }
    );

    if (!supabaseResponse.ok) {
      const errorText = await supabaseResponse.text();

      console.error("Supabase insert failed:", errorText);

      return res.status(502).json({
        success: false,
        error: "Supabase visitor save failed"
      });
    }

    // STEP 6: Return invite link
    stage = "completed";

    return res.status(200).json({
      success: true,
      visitor_id: visitorId,
      invite_link: inviteLink
    });

  } catch (error) {
    console.error("Create invite error:", {
      stage: stage,
      message: error.message
    });

    return res.status(500).json({
      success: false,
      error: "Server error",
      stage: stage
    });
  }
}
