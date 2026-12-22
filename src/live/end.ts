// Only the user can end a session. The model may ask through end_conversation, but the session ends
// only on the user's own words (checked here, not by the model) or on a button press.

// The whole utterance must be the request, optionally with a short "ok"/"好" or thanks before it and
// "please"/"吧" after it, so "don't end the session" or "add 'end session' to the list" does not count.
// "confirm", "yes" and "stop" are left out on purpose: they answer other questions.
const END_UTTERANCE_RE =
  /^(?:好的?|對|对|是的?|嗯|ok(?:ay)?|yes|yeah|yep)?(?:thanks|thankyou|謝謝你?|谢谢你?)?(?:(?:please|請|请)?(?:end|stop|finish)(?:the|this|our)?(?:voice)?(?:session|conversation|chat)|(?:請|请)?(?:結束|结束)(?:這次|这次|這個|这个|語音|语音)?(?:對話|对话|會話|会话|session)|goodbye|bye(?:bye)?|再見|再见|掰掰|拜拜)(?:now|please|thanks|thankyou|謝謝|谢谢)?(?:吧|了|喔|哦|啊|囉|啰)?$/;

export function isEndUtterance(text: string): boolean {
  const compact = text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  return END_UTTERANCE_RE.test(compact);
}

/** Result of end_conversation while the session is still running. */
export const END_NEEDS_USER = {
  ok: false,
  status: "waiting_for_user",
  instruction:
    "The session is still running; you cannot end it. The panel now shows an \"End session?\" prompt. If the user asked to end, tell them to say exactly \"end session\" (Chinese speakers: 「結束對話」) or press End session; \"yes\" and \"confirm\" do not end it. If the user did not ask to end, do not mention ending and carry on. Do not call end_conversation again for the same request.",
} as const;
