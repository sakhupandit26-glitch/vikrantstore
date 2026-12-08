export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  try {
    const {
      CHANNEL_ID,
      SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY,
      TELEGRAM_WEBHOOK_SECRET,
      META_PIXEL_ID,
      META_ACCESS_TOKEN,
      META_TEST_EVENT_CODE
    } = process.env;

    const secret = req.headers["x-telegram-bot-api-secret-token"];

    if (!TELEGRAM_WEBHOOK_SECRET || secret !== TELEGRAM_WEBHOOK_SECRET) {
      return res.status(401).json({ error: "Unauthorized" });
    }

    if (
      !CHANNEL_ID ||
      !SUPABASE_URL ||
      !SUPABASE_SERVICE_ROLE_KEY ||
      !META_PIXEL_ID ||
      !META_ACCESS_TOKEN
    ) {
      throw new Error("Missing environment variables");
    }

    const update = req.body;
    const supabaseBase = SUPABASE_URL.trim().replace(/\/+$/, "");

    const headers = {
      apikey: SUPABASE_SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json"
    };

    // STEP 1: Join request received — save details only.
    // No Meta event is sent at this stage.
    const joinRequest = update?.chat_join_request;

    if (joinRequest) {
      if (String(joinRequest.chat?.id) !== String(CHANNEL_ID)) {
        return res.status(200).json({ ok: true });
      }

      const inviteLink = joinRequest.invite_link?.invite_link;

      if (!inviteLink || !joinRequest.from?.id) {
        return res.status(200).json({ ok: true });
      }

      const url = new URL(`${supabaseBase}/rest/v1/telegram_visitors`);
      url.searchParams.set("invite_link", `eq.${inviteLink}`);

      const save = await fetch(url, {
        method: "PATCH",
        headers: { ...headers, Prefer: "return=minimal" },
        body: JSON.stringify({
          telegram_user_id: joinRequest.from.id,
          request_at: new Date(joinRequest.date * 1000).toISOString()
        })
      });

      if (!save.ok) {
        throw new Error(`Join request save failed: ${await save.text()}`);
      }

      return res.status(200).json({
        ok: true,
        message: "Request saved; waiting for admin approval"
      });
    }

    // STEP 2: Detect actual membership approval.
    const memberUpdate = update?.chat_member;

    if (!memberUpdate) {
      return res.status(200).json({ ok: true });
    }

    if (String(memberUpdate.chat?.id) !== String(CHANNEL_ID)) {
      return res.status(200).json({ ok: true });
    }

    const oldMember = memberUpdate.old_chat_member;
    const newMember = memberUpdate.new_chat_member;

    function isMember(member) {
      return (
        member?.status === "creator" ||
        member?.status === "administrator" ||
        member?.status === "member" ||
        (member?.status === "restricted" && member?.is_member === true)
      );
    }

    // Only a transition from non-member to member counts as approval.
    if (isMember(oldMember) || !isMember(newMember)) {
      return res.status(200).json({ ok: true });
    }

    const telegramUserId = newMember?.user?.id;

    if (!telegramUserId) {
      return res.status(200).json({ ok: true });
    }

    // STEP 3: Claim this visitor exactly once.
    const claimUrl = new URL(`${supabaseBase}/rest/v1/telegram_visitors`);
    claimUrl.searchParams.set("select", "visitor_id,fbp,fbc,ip_address,user_agent");
    claimUrl.searchParams.set("telegram_user_id", `eq.${telegramUserId}`);
    claimUrl.searchParams.set("meta_event_sent", "eq.false");

    const claimResponse = await fetch(claimUrl, {
      method: "PATCH",
      headers: { ...headers, Prefer: "return=representation" },
      body: JSON.stringify({
        meta_event_sent: true,
        subscribed_at: new Date(memberUpdate.date * 1000).toISOString()
      })
    });

    if (!claimResponse.ok) {
      throw new Error(`Visitor claim failed: ${await claimResponse.text()}`);
    }

    const claimed = await claimResponse.json();
    const visitor = claimed[0];

    if (!visitor) {
      return res.status(200).json({
        ok: true,
        message: "No pending visitor found or event already processed"
      });
    }

    // STEP 4: Send Subscribe to Meta after approval.
    const eventPayload = {
      data: [{
        event_name: "Subscribe",
        event_time: memberUpdate.date,
        event_id: visitor.visitor_id,
        action_source: "website",
        event_source_url: "https://saifshops.vercel.app/",
        user_data: {
          ...(visitor.fbp ? { fbp: visitor.fbp } : {}),
          ...(visitor.fbc ? { fbc: visitor.fbc } : {}),
          ...(visitor.ip_address
            ? { client_ip_address: visitor.ip_address }
            : {}),
          ...(visitor.user_agent
            ? { client_user_agent: visitor.user_agent }
            : {})
        }
      }]
    };

    if (META_TEST_EVENT_CODE) {
      eventPayload.test_event_code = META_TEST_EVENT_CODE;
    }

    const metaResponse = await fetch(
      `https://graph.facebook.com/v27.0/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(META_ACCESS_TOKEN)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(eventPayload)
      }
    );

    const metaData = await metaResponse.json();

    if (!metaResponse.ok || metaData.error) {
      // Allow Telegram to retry if Meta rejects the event.
      const resetUrl = new URL(`${supabaseBase}/rest/v1/telegram_visitors`);
      resetUrl.searchParams.set("visitor_id", `eq.${visitor.visitor_id}`);

      await fetch(resetUrl, {
        method: "PATCH",
        headers: { ...headers, Prefer: "return=minimal" },
        body: JSON.stringify({ meta_event_sent: false })
      });

      throw new Error(`Meta CAPI error: ${JSON.stringify(metaData)}`);
    }

    console.log("Approved Subscribe event sent:", visitor.visitor_id);

    return res.status(200).json({
      success: true,
      event: "Subscribe",
      stage: "admin_approved"
    });

  } catch (error) {
    console.error("Webhook error:", error.message);
    return res.status(500).json({ error: "Webhook processing failed" });
  }
}
