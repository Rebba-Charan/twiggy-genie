import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { interpretAgentIntent, type OllamaIntent } from './ollama.js';

type ToolCall = {
  name: string;
  arguments: Record<string, unknown>;
  result: unknown;
};

export type AgentState = {
  pendingConfirmationId?: string;
  pendingExtraConfirmation?: boolean;
  extraConfirmationAsked?: boolean;
  lastDishId?: string;
  lastOrderId?: string;
  pendingPreview?: boolean;
};

type PersistedAgentState = Omit<AgentState, 'pendingConfirmationId'>;

const persistedAgentStateSchema = z.object({
  pendingExtraConfirmation: z.boolean().optional(),
  extraConfirmationAsked: z.boolean().optional(),
  lastDishId: z.string().optional(),
  lastOrderId: z.string().optional(),
  pendingPreview: z.boolean().optional(),
}).strict();

const pendingConfirmations = new Map<string, { id: string; expiresAt: number }>();

export function serializeAgentState(state: AgentState): string {
  return JSON.stringify({
    pendingExtraConfirmation: state.pendingExtraConfirmation,
    extraConfirmationAsked: state.extraConfirmationAsked,
    lastDishId: state.lastDishId,
    lastOrderId: state.lastOrderId,
    pendingPreview: state.pendingPreview,
  });
}

export function parsePersistedAgentState(serialized: string): PersistedAgentState {
  let value: unknown;
  try {
    value = JSON.parse(serialized);
  } catch {
    throw new Error('Stored Genie conversation state is invalid JSON.');
  }
  const parsed = persistedAgentStateSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error('Stored Genie conversation state has an invalid shape.');
  }
  return parsed.data;
}

async function loadAgentState(prisma: PrismaClient, userId: string): Promise<AgentState> {
  const conversation = await prisma.agentConversation.findUnique({ where: { userId } });
  const state: AgentState = conversation
    ? parsePersistedAgentState(conversation.stateJson)
    : {};
  const pending = pendingConfirmations.get(userId);
  if (pending && pending.expiresAt > Date.now()) {
    state.pendingConfirmationId = pending.id;
  } else {
    pendingConfirmations.delete(userId);
  }
  return state;
}

async function saveAgentState(
  prisma: PrismaClient,
  userId: string,
  state: AgentState,
): Promise<void> {
  if (state.pendingConfirmationId) {
    const pending = pendingConfirmations.get(userId);
    if (pending?.id !== state.pendingConfirmationId) {
      pendingConfirmations.set(userId, {
        id: state.pendingConfirmationId,
        expiresAt: Date.now() + 10 * 60 * 1000,
      });
    }
  } else {
    pendingConfirmations.delete(userId);
  }

  await prisma.agentConversation.upsert({
    where: { userId },
    create: { userId, stateJson: serializeAgentState(state) },
    update: { stateJson: serializeAgentState(state) },
  });
}

function parseToolText(result: Awaited<ReturnType<Client['callTool']>>): unknown {
  const content = (result.content as Array<{ type: string; text?: string }> | undefined)
    ?.find((item) => item.type === 'text');
  if (content?.type === 'text' && content.text) {
    try {
      return JSON.parse(content.text);
    } catch {
      return content.text;
    }
  }
  return result;
}

export async function callMcpTool(
  token: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ call: ToolCall }> {
  const baseUrl = process.env.MCP_URL ??
    `http://127.0.0.1:${process.env.PORT ?? '3000'}/mcp`;
  const transport = new StreamableHTTPClientTransport(new URL(baseUrl), {
    requestInit: {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json, text/event-stream',
      },
    },
  });
  const client = new Client({ name: 'twiggy-genie-agent', version: '1.0.0' });
  await client.connect(transport);
  try {
    const result = await client.callTool({ name, arguments: args });
    return { call: { name, arguments: args, result: parseToolText(result) } };
  } finally {
    await client.close();
  }
}

export function quantityFromText(message: string): number {
  const quantities =
    '(\\d+|one|two|three|four|five|six|seven|eight|nine|ten)';
  const match = new RegExp(
    `\\b(?:make it|for|order|add)\\s+${quantities}\\b|^\\s*${quantities}\\b`,
    'i',
  ).exec(message);
  const value = match?.[1] ?? match?.[2];
  if (!value) return 1;

  const words: Record<string, number> = {
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
  };
  const quantity = /^\d+$/.test(value) ? Number(value) : words[value.toLowerCase()];
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 50) {
    throw new Error('Quantity must be between 1 and 50.');
  }
  return quantity;
}

function cuisineFromText(message: string): string | undefined {
  const cuisines = [
    'South Indian',
    'Chinese',
    'Biryani',
    'Street Food',
    'Healthy',
    'Desserts',
    'North Indian',
  ];
  return cuisines.find((cuisine) => message.toLowerCase().includes(cuisine.toLowerCase()));
}

function isAmbiguous(message: string): boolean {
  const ambiguous = ['something nice', 'make it two', 'what is good', 'surprise me'];
  return ambiguous.some((phrase) => message.toLowerCase().includes(phrase)) &&
    !/order|cart|pay|place|track|cancel/i.test(message);
}

function extractMaxPrice(message: string): number | undefined {
  const match = message.match(/(?:under|below|less than)\s*₹?\s*(\d+)/i);
  return match ? Number(match[1]) : undefined;
}

export function isMealSuggestionRequest(message: string): boolean {
  return /\b(?:suggest|recommend(?:ation)?|what should i eat|what can i eat|what to eat|meal ideas?|something to eat|pick something)\b/i
    .test(message);
}

export function requestedMealPeriod(
  message: string,
): 'breakfast' | 'lunch' | 'snacks' | 'dinner' | undefined {
  const lower = message.toLowerCase();
  if (/\b(?:breakfast|nashta)\b/.test(lower)) return 'breakfast';
  if (/\b(?:lunch|dopahar)\b/.test(lower)) return 'lunch';
  if (/\b(?:snack|snacks)\b/.test(lower)) return 'snacks';
  if (/\b(?:dinner|raat)\b/.test(lower)) return 'dinner';
  return undefined;
}

export function isOrderMemoryRequest(message: string): boolean {
  return /\b(?:usual|usually|past orders?|order history|what do i order|my (?:favourite|favorite)|based on (?:my )?orders)\b/i
    .test(message);
}

function restaurantNameFromMessage(message: string): string | undefined {
  const match = message.match(/\bfrom\s+(.+?)(?:[?.!,]|$)/i);
  return match?.[1].trim();
}

export function extractDishTerms(message: string): string[] {
  const terms: Array<[RegExp, string]> = [
    [/\bnaan\b/i, 'naan'],
    [/\bpan(?:ee|ne)r\b/i, 'paneer'],
    [/\bidli\b/i, 'idli'],
    [/\bsambar\b/i, 'sambar'],
    [/\bdosa\b/i, 'dosa'],
    [/\bchicken\b/i, 'chicken'],
    [/\bmutton\b/i, 'mutton'],
    [/\bbir(?:i)?yani(?:s)?\b/i, 'biryani'],
    [/\brice\b/i, 'rice'],
    [/\bchole\b/i, 'chole'],
    [/\bbhature\b/i, 'bhature'],
    [/\bparatha\b/i, 'paratha'],
    [/\bbutter\b/i, 'butter'],
    [/\bmasala\b/i, 'masala'],
    [/\btikka\b/i, 'tikka'],
    [/\bdal\b/i, 'dal'],
    [/\bmakhani\b/i, 'makhani'],
    [/\bpav\b/i, 'pav'],
    [/\bbhaji\b/i, 'bhaji'],
    [/\bvada\b/i, 'vada'],
    [/\bupma\b/i, 'upma'],
    [/\bnoodles\b/i, 'noodles'],
    [/\bmanchurian\b/i, 'manchurian'],
    [/\bpuri\b/i, 'puri'],
    [/\bdabeli\b/i, 'dabeli'],
    [/\bpani\b/i, 'pani'],
  ];
  return terms.filter(([pattern]) => pattern.test(message)).map(([, term]) => term);
}

export function matchesBiryaniRequest(request: string, dishName: string): boolean {
  const biryaniPattern = /\bbir(?:i)?yani(?:s)?\b/i;
  if (!biryaniPattern.test(request) || !biryaniPattern.test(dishName)) return false;
  return !/\bchicken\b/i.test(request) || /\bchicken\b/i.test(dishName);
}

export function isHinglishMessage(message: string): boolean {
  return /[\u0900-\u097f]|\b(?:mujhe|aap|mera|meri|mere|chahiye|karo|kardo|kar\s+do|mangao|manga|dikhao|dikhana|hatao|nikalo|khau|khaun|haan|nahi|batao|kya)\b/i
    .test(message);
}

export function normalizeHinglishMessage(message: string): string {
  let normalized = message.trim();
  const hindiWords: Array<[RegExp, string]> = [
    [/मुझे/g, 'mujhe'], [/आप/g, 'aap'], [/मेरा/g, 'mera'], [/मेरी/g, 'meri'],
    [/चाहिए/g, 'chahiye'], [/मंगाओ|मंगा दो/g, 'mangao'], [/करो|कर दो/g, 'karo'],
    [/कार्ट में/g, 'cart mein'], [/कार्ट/g, 'cart'], [/से/g, 'se'], [/दिखाओ|दिखाना/g, 'dikhao'], [/हटाओ|निकालो/g, 'hatao'],
    [/क्या खाऊँ|क्या खाऊं/g, 'kya khau'], [/सुझाव/g, 'suggest'], [/लंच/g, 'lunch'],
    [/नाश्ता/g, 'breakfast'], [/दोपहर/g, 'lunch'], [/रात/g, 'dinner'],
    [/डिनर/g, 'dinner'], [/ब्रेकफास्ट/g, 'breakfast'], [/ऑर्डर/g, 'order'],
    [/हाँ/g, 'haan'], [/नहीं/g, 'nahi'], [/रद्द/g, 'cancel'], [/स्थिति/g, 'status'],
    [/पनीर/g, 'paneer'], [/चिकन/g, 'chicken'], [/बिरयानी/g, 'biryani'],
    [/नान/g, 'naan'], [/डोसा/g, 'dosa'], [/इडली/g, 'idli'], [/सांभर/g, 'sambar'],
    [/दाल/g, 'dal'], [/मसाला/g, 'masala'], [/बताओ/g, 'batao'],
  ];
  for (const [pattern, replacement] of hindiWords) normalized = normalized.replace(pattern, replacement);

  const affirmativePrefixedRequest = normalized.match(
    /^(?:haan|han|ji haan)\s+((?:mujhe|aap|mera|meri)\b.+)$/i,
  );
  if (affirmativePrefixedRequest) normalized = affirmativePrefixedRequest[1];
  if (/^(?:haan|han|yes|yep|ji haan|haan ji)[.!?]*$/i.test(normalized)) return 'yes';
  if (/^(?:nahi|nahin|no|mat karo)[.!?]*$/i.test(normalized)) return 'no';
  if (/^(?:kya\s+)?(?:khau|khaun|khana chahiye)\??$/i.test(normalized)) {
    return 'what should I eat now';
  }
  if (/^(?:(?:mera|meri|my)\s+)?cart\s+(?:dikhao|dikhana|dekho|dekhna)$/i.test(normalized)) return 'show cart';
  if (/^(?:suggest|recommend)(?:\s+(?:karo|karna))?(?:\s+(?:for\s+)?(breakfast|lunch|snacks?|dinner))?$/i.test(normalized)) {
    const period = normalized.match(/\b(breakfast|lunch|snacks?|dinner)\b/i)?.[1];
    return `suggest something${period ? ` for ${period}` : ' now'}`;
  }
  const removeMatch = normalized.match(/^cart\s+(?:se|mein se)\s+(.+?)\s+(?:hatao|nikalo|remove karo)$/i);
  if (removeMatch) return `remove ${removeMatch[1]} from cart`;
  const orderMatch = normalized.match(/^(?:mujhe\s+)?(.+?)\s+(?:order\s+)?(?:chahiye|mangao|manga do|order karo|order kar do)$/i);
  if (orderMatch) return `order ${orderMatch[1]}`;
  const addMatch = normalized.match(/^(.+?)\s+(?:cart mein\s+)?add kar(?:o|do|na)?$/i);
  if (addMatch) return `order ${addMatch[1]}`;
  if (/^(?:order\s+)?(?:status|track)(?:\s+(?:batao|dikhao))?$/i.test(normalized)) return 'track order';
  if (/^(?:order\s+)?cancel(?:\s+karo)?$/i.test(normalized)) return 'cancel order';
  return normalized;
}

export function toHinglishReply(message: string): string {
  const replacements: Array<[RegExp, string]> = [
    [/Order placed successfully\./gi, 'Order successfully place ho gaya.'],
    [/estimated ETA is/gi, 'estimated ETA hai'],
    [/Your previous checkout needs a fresh confirmation\./gi,
      'Aapke pichhle checkout ke liye nayi confirmation chahiye.'],
    [/This total is above ₹2,000\. Please confirm the high-value order by replying "yes" again\./gi,
      'Total ₹2,000 se zyada hai. High-value order confirm karne ke liye "haan" reply karein.'],
    [/Your cart has/gi, 'Aapke cart mein'],
    [/items and totals/gi, 'items hain aur total'],
    [/Cart preview:/gi, 'Cart preview:'],
    [/Reply "yes" to place the order or "no" to keep editing\./gi,
      'Order place karne ke liye "haan" bolein, ya cart edit karne ke liye "nahi".'],
    [/I couldn't find/gi, 'Mujhe nahi mila'],
    [/I could not find/gi, 'Mujhe nahi mila'],
    [/I did not add anything\./gi, 'Maine cart mein kuch add nahi kiya.'],
    [/I haven't changed your cart\./gi, 'Maine aapka cart change nahi kiya.'],
    [/I have not changed your cart\./gi, 'Maine aapka cart change nahi kiya.'],
    [/These are suggestions only;/gi, 'Yeh sirf suggestions hain;'],
    [/Would you like me to add one\?/gi, 'Kya main inmein se koi ek add karun?'],
    [/Based on your recent orders, your usual choices are:/gi,
      'Aapke recent orders ke hisaab se, aap aksar yeh order karte hain:'],
    [/I do not have any past orders to learn your preferences from yet\./gi,
      'Abhi aapke past orders nahi hain, isliye aapki preferences ka pata nahi.'],
    [/Your cart is already empty\./gi, 'Aapka cart pehle se empty hai.'],
    [/Which dish would you like me to remove\?/gi, 'Aap kaunsa dish remove karna chahenge?'],
    [/Removed /gi, 'Remove kar diya: '],
    [/ from your cart\./gi, ' aapke cart se.'],
    [/Nothing was changed\./gi, 'Kuch change nahi kiya.'],
    [/Which one should I remove:/gi, 'Kaunsa remove karun:'],
    [/What cuisine, meal type, or dietary preference should I prioritize\?/gi,
      'Aap kaunsi cuisine, meal ya diet preference chahte hain?'],
    [/Order was not placed\./gi, 'Order place nahi hua.'],
    [/The order was not placed\. Your cart is unchanged\./gi,
      'Order place nahi hua. Aapka cart same hai.'],
    [/Order (.+?) is (PLACED|ACCEPTED|PREPARING|OUT_FOR_DELIVERY|DELIVERED);/gi,
      'Order $1 ka status $2 hai;'],
    [/I found matching restaurants\./gi, 'Mujhe matching restaurants mil gaye.'],
    [/Tell me a dish or cuisine to add from the menu\./gi, 'Menu se add karne ke liye dish ya cuisine batayein.'],
  ];
  return replacements.reduce(
    (localized, [pattern, replacement]) => localized.replace(pattern, replacement),
    message,
  );
}

async function previewForConfirmation(
  token: string,
  state: AgentState,
  emitTool: (call: ToolCall) => void,
  introduction = '',
  cartChanged = true,
): Promise<{ reply: string; cartChanged: boolean }> {
  const preview = await callMcpTool(token, 'preview_order', {});
  emitTool(preview.call);
  const result = preview.call.result as Record<string, unknown>;
  if (result.confirmation_id) {
    state.pendingConfirmationId = String(result.confirmation_id);
    state.pendingExtraConfirmation = result.extra_confirmation_required === true;
    state.extraConfirmationAsked = false;
    state.pendingPreview = true;
    const extra = result.extra_confirmation_required
      ? ' This total is above ₹2,000, so I need extra confirmation.'
      : '';
    const prefix = introduction ? `${introduction} ` : '';
    return {
      reply: `${prefix}Cart preview: ₹${result.total}, ETA ${result.eta_minutes} minutes.${extra} Reply "yes" to place the order or "no" to keep editing.`,
      cartChanged,
    };
  }

  state.pendingConfirmationId = undefined;
  state.pendingPreview = false;
  state.pendingExtraConfirmation = false;
  state.extraConfirmationAsked = false;
  return {
    reply: String(result.error ?? 'I could not create a cart preview.'),
    cartChanged: false,
  };
}

async function processAgentMessageEnglish(
  token: string,
  message: string,
  emitTool: (call: ToolCall) => void,
  state: AgentState,
  llmIntent?: OllamaIntent,
): Promise<{ reply: string; cartChanged: boolean }> {
  const normalized = message.trim();
  const lower = normalized.toLowerCase();
  const llmDishTerms = (llmIntent?.dish_terms ?? []).flatMap((term) =>
    term.split(/\s+/).map((part) => part.trim().toLowerCase()).filter(Boolean),
  );
  const dishTerms = [...new Set([
    ...extractDishTerms(normalized),
    ...llmDishTerms,
  ])];
  const explicitQuantityChange =
    /make it\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b/i.test(normalized);
  let cartChanged = false;

  if (
    llmIntent?.action === 'clarify' &&
    llmIntent.clarification_question &&
    !state.pendingPreview
  ) {
    return {
      reply: llmIntent.clarification_question,
      cartChanged: false,
    };
  }

  if (
    /^(yes|yep|confirm|place it|go ahead)\b/i.test(normalized) &&
    state.pendingPreview &&
    !state.pendingConfirmationId
  ) {
    return previewForConfirmation(
      token,
      state,
      emitTool,
      'Your previous checkout needs a fresh confirmation.',
      false,
    );
  }

  if (/^(yes|yep|confirm|place it|go ahead)\b/i.test(normalized) && state.pendingConfirmationId) {
    if (state.pendingExtraConfirmation && !state.extraConfirmationAsked) {
      state.extraConfirmationAsked = true;
      return {
        reply: 'This total is above ₹2,000. Please confirm the high-value order by replying "yes" again.',
        cartChanged: false,
      };
    }
    const placed = await callMcpTool(token, 'place_order', {
      confirmation_id: state.pendingConfirmationId,
      extra_confirmation: state.pendingExtraConfirmation === true,
    });
    emitTool(placed.call);
    const result = placed.call.result as Record<string, unknown>;
    if (result.order_id) {
      state.lastOrderId = String(result.order_id);
      state.pendingConfirmationId = undefined;
      state.pendingPreview = false;
      state.pendingExtraConfirmation = false;
      state.extraConfirmationAsked = false;
      cartChanged = true;
      return {
        reply: `Order placed successfully. Order ${result.order_id} is ${result.status}; estimated ETA is ${result.eta_minutes} minutes.`,
        cartChanged,
      };
    }
    if (/invalid or expired confirmation_id/i.test(String(result.error))) {
      state.pendingConfirmationId = undefined;
      return previewForConfirmation(
        token,
        state,
        emitTool,
        'Your previous checkout needs a fresh confirmation.',
        false,
      );
    }
    return { reply: String(result.error ?? 'I could not place the order.'), cartChanged };
  }

  if (/^(no|cancel|don.?t place|stop)\b/i.test(normalized) && state.pendingPreview) {
    state.pendingConfirmationId = undefined;
    state.pendingPreview = false;
    state.pendingExtraConfirmation = false;
    state.extraConfirmationAsked = false;
    return { reply: 'The order was not placed. Your cart is unchanged.', cartChanged: false };
  }

  if (state.pendingPreview) {
    state.pendingConfirmationId = undefined;
    state.pendingPreview = false;
    state.pendingExtraConfirmation = false;
    state.extraConfirmationAsked = false;
  }

  if (isMealSuggestionRequest(normalized)) {
    const period = requestedMealPeriod(normalized);
    const suggested = await callMcpTool(token, 'suggest_meals', {
      meal_period: period,
    });
    emitTool(suggested.call);
    const result = suggested.call.result as {
      meal_period?: string;
      suggestions?: Array<Record<string, unknown>>;
      error?: string;
    };
    if (result.error) return { reply: result.error, cartChanged: false };
    const suggestions = result.suggestions ?? [];
    if (!suggestions.length) {
      return {
        reply: `I couldn't find a safe option from a restaurant open now for ${result.meal_period ?? 'this meal period'}. I haven't changed your cart.`,
        cartChanged: false,
      };
    }
    const suggestionsText = suggestions.slice(0, 3).map((suggestion) =>
      `${String(suggestion.dish_name)} from ${String(suggestion.restaurant_name)} (₹${String(suggestion.price)}, about ${String(suggestion.eta_minutes)} min)`,
    ).join('; ');
    const hasMealMatch = suggestions[0]?.meal_match === true;
    return {
      reply: `${hasMealMatch ? `For ${result.meal_period}, you could try` : `I couldn't find a dish specifically matching ${result.meal_period}, but these safe options are available now`}: ${suggestionsText}. These are suggestions only; I haven't changed your cart. Would you like me to add one?`,
      cartChanged: false,
    };
  }

  if (isOrderMemoryRequest(normalized)) {
    const restaurantName = restaurantNameFromMessage(normalized);
    const memory = await callMcpTool(token, 'get_order_preferences', {
      restaurant_name: restaurantName,
    });
    emitTool(memory.call);
    const result = memory.call.result as {
      preferences?: Array<Record<string, unknown>>;
      error?: string;
    };
    if (result.error) return { reply: result.error, cartChanged: false };
    const preferences = result.preferences ?? [];
    if (!preferences.length) {
      return {
        reply: restaurantName
          ? `I couldn't find any recent orders from ${restaurantName} in your history. I haven't changed your cart.`
          : 'I do not have any past orders to learn your preferences from yet. I have not changed your cart.',
        cartChanged: false,
      };
    }
    const usual = preferences.slice(0, 3).map((preference) =>
      `${String(preference.dish_name)} from ${String(preference.restaurant_name)} (${String(preference.order_count)} ${Number(preference.order_count) === 1 ? 'order' : 'orders'})`,
    ).join('; ');
    return {
      reply: `Based on your recent orders, your usual choices are: ${usual}. I haven't changed your cart. Would you like me to add one?`,
      cartChanged: false,
    };
  }

  if (/^(cart|show cart|view cart)\b/i.test(normalized)) {
    const cart = await callMcpTool(token, 'view_cart', {});
    emitTool(cart.call);
    const result = cart.call.result as { items?: unknown[]; total?: number };
    return {
      reply: `Your cart has ${result.items?.length ?? 0} items and totals ₹${result.total ?? 0}.`,
      cartChanged: false,
    };
  }

  if (/^(?:please\s+)?(?:remove|delete|take out)\b/i.test(normalized)) {
    const cart = await callMcpTool(token, 'view_cart', {});
    emitTool(cart.call);
    const items = (cart.call.result as { items?: Array<Record<string, unknown>> }).items ?? [];
    if (!items.length) return { reply: 'Your cart is already empty.', cartChanged: false };

    const query = normalized
      .replace(/^(?:please\s+)?(?:remove|delete|take out)\s+/i, '')
      .replace(/\s+(?:from|out of)\s+(?:my\s+)?cart\b.*$/i, '')
      .replace(/^(?:the|an?|one)\s+/i, '')
      .replace(/^(?:item|dish)$/i, '')
      .trim()
      .toLowerCase();
    const terms = query.split(/\s+/).filter((term) =>
      !['item', 'dish', 'cart', 'my', 'from', 'the', 'a', 'an', 'one'].includes(term),
    );
    const matches = items.filter((item) =>
      terms.every((term) => String(item.name).toLowerCase().includes(term)),
    );
    if (!matches.length) {
      return {
        reply: query
          ? `I could not find "${query}" in your cart. Nothing was changed.`
          : 'Which item would you like me to remove?',
        cartChanged: false,
      };
    }
    if (matches.length > 1) {
      return {
        reply: `Which one should I remove: ${matches.map((item) => String(item.name)).join(', ')}?`,
        cartChanged: false,
      };
    }

    const item = matches[0];
    const edited = await callMcpTool(token, 'edit_cart', {
      dish_id: String(item.dish_id),
      quantity: 0,
    });
    emitTool(edited.call);
    const result = edited.call.result as Record<string, unknown>;
    if (result.error) return { reply: String(result.error), cartChanged: false };
    return { reply: `Removed ${String(item.name)} from your cart.`, cartChanged: true };
  }

  if (/track|status/i.test(normalized)) {
    const id = normalized.match(/(?:TG|[A-Za-z]{2,6}[0-9][A-Za-z0-9]+)/i)?.[0] ?? state.lastOrderId;
    if (!id) return { reply: 'Which order should I track?', cartChanged: false };
    const tracked = await callMcpTool(token, 'track_order', { order_id: id });
    emitTool(tracked.call);
    const result = tracked.call.result as Record<string, unknown>;
    return {
      reply: result.status
        ? `Order ${result.order_id} is ${result.status}.`
        : String(result.error ?? 'I could not find that order.'),
      cartChanged: false,
    };
  }

  if (/cancel.*order|order.*cancel/i.test(normalized)) {
    const id = normalized.match(/(?:TG|[A-Za-z]{2,6}[0-9][A-Za-z0-9]+)/i)?.[0] ?? state.lastOrderId;
    if (!id) return { reply: 'Which order should I cancel?', cartChanged: false };
    const cancelled = await callMcpTool(token, 'cancel_order', { order_id: id });
    emitTool(cancelled.call);
    const result = cancelled.call.result as Record<string, unknown>;
    return {
      reply: result.status
        ? `Order ${result.order_id} is now ${result.status}.`
        : String(result.error ?? 'I could not cancel that order.'),
      cartChanged: false,
    };
  }

  if (isAmbiguous(normalized) && !state.lastDishId) {
    return {
      reply: 'What cuisine, meal type, or dietary preference should I prioritize?',
      cartChanged: false,
    };
  }

  if (explicitQuantityChange && state.lastDishId) {
    const quantity = quantityFromText(normalized);
    const edit = await callMcpTool(token, 'edit_cart', {
      dish_id: state.lastDishId,
      quantity,
    });
    emitTool(edit.call);
    cartChanged = true;
  } else if (explicitQuantityChange) {
    const cart = await callMcpTool(token, 'view_cart', {});
    emitTool(cart.call);
    const items = (cart.call.result as { items?: Array<Record<string, unknown>> }).items ?? [];
    const item = items[items.length - 1];
    if (!item) return { reply: 'Which dish should I change the quantity for?', cartChanged: false };
    state.lastDishId = String(item.dish_id);
    const edit = await callMcpTool(token, 'edit_cart', {
      dish_id: item.dish_id,
      quantity: quantityFromText(normalized),
    });
    emitTool(edit.call);
    cartChanged = true;
  }

  const wantsOrder = /order|buy|place|checkout/i.test(normalized);
  const wantsPreview = wantsOrder || dishTerms.length > 0 ||
    /cart|preview|dinner|lunch|meal|food|jain|vegetarian|biryani|dosa|chicken|chinese|dessert|make it|swap|replace|switch/i.test(normalized);

  if (wantsPreview) {
    if (/swap|replace|switch/i.test(normalized)) {
      const cart = await callMcpTool(token, 'view_cart', {});
      emitTool(cart.call);
      const items = (cart.call.result as { items?: Array<Record<string, unknown>> }).items ?? [];
      const target = items.find((item) =>
        normalized.toLowerCase().includes('paneer')
          ? String(item.name).toLowerCase().includes('paneer')
          : true,
      );
      if (!target) return { reply: 'I could not find that dish in your cart to swap.', cartChanged: false };

      const menu = await callMcpTool(token, 'get_menu', {
        restaurant_id: String(target.restaurant_id),
      });
      emitTool(menu.call);
      const menuResult = menu.call.result as { dishes?: Array<Record<string, unknown>> };
      const currentDish = menuResult.dishes?.find((dish) => dish.id === target.dish_id);
      const maxSpice = currentDish ? Number(currentDish.spice_level) : 6;
      const replacement = menuResult.dishes?.find((dish) =>
        dish.id !== target.dish_id &&
        Number(dish.spice_level) < maxSpice &&
        Number(dish.price) <= Number(target.unit_price),
      );
      if (!replacement) {
        return { reply: 'I could not find a less-spicy alternative at that restaurant.', cartChanged: false };
      }

      const remove = await callMcpTool(token, 'edit_cart', {
        dish_id: target.dish_id,
        quantity: 0,
      });
      emitTool(remove.call);
      const add = await callMcpTool(token, 'edit_cart', {
        dish_id: replacement.id,
        quantity: Number(target.quantity),
      });
      emitTool(add.call);
      if ((add.call.result as Record<string, unknown>).error) {
        return { reply: String((add.call.result as Record<string, unknown>).error), cartChanged: true };
      }
      state.lastDishId = String(replacement.id);
      cartChanged = true;
    }

    if (/\bbir(?:i)?yani(?:s)?\b/i.test(normalized)) {
      const quantity = quantityFromText(normalized);
      const cuisine = 'Biryani';
      const search = await callMcpTool(token, 'search_restaurants', {
        cuisine,
        dish_terms: dishTerms,
        max_eta: 60,
      });
      emitTool(search.call);
      let restaurants = (search.call.result as Array<Record<string, unknown>>) ?? [];
      if (!restaurants.length) {
        const fallback = await callMcpTool(token, 'search_restaurants', {
          dish_terms: dishTerms,
          max_eta: 60,
        });
        emitTool(fallback.call);
        restaurants = (fallback.call.result as Array<Record<string, unknown>>) ?? [];
      }
      if (!restaurants.length) {
        return {
          reply: /\bchicken\b/i.test(normalized)
            ? 'I could not find a chicken biryani that fits your diet and allergen settings. I did not add anything. Would you like me to look for a vegetarian biryani instead?'
            : 'I could not find a biryani that fits your diet and allergen settings. I did not add anything.',
          cartChanged: false,
        };
      }
      if (restaurants.length) {
        let dish: Record<string, unknown> | undefined;
        for (const restaurant of restaurants.slice(0, 8)) {
          const menu = await callMcpTool(token, 'get_menu', {
            restaurant_id: String(restaurant.id),
          });
          emitTool(menu.call);
          const menuResult = menu.call.result as { dishes?: Array<Record<string, unknown>> };
          dish = menuResult.dishes?.find((item) =>
            matchesBiryaniRequest(normalized, String(item.name)),
          );
          if (dish) break;
        }
        if (!dish) {
          const requestedChicken = /\bchicken\b/i.test(normalized);
          return {
            reply: requestedChicken
              ? 'I could not find a chicken biryani that fits your diet and allergen settings. I did not add anything. Would you like me to look for a vegetarian biryani instead?'
              : 'I could not find a biryani that fits your diet and allergen settings. I did not add anything.',
            cartChanged: false,
          };
        }

        state.lastDishId = String(dish.id);
        const add = await callMcpTool(token, 'add_to_cart', {
          dish_id: dish.id,
          quantity,
        });
        emitTool(add.call);
        const addResult = add.call.result as Record<string, unknown>;
        if (addResult.error) {
          return { reply: String(addResult.error), cartChanged: false };
        }
        cartChanged = true;
      }
    } else if (
      !/cart|make it|swap|replace|switch/i.test(normalized) &&
      !/^(?:checkout|place(?: the)? order|order (?:it|my cart|the cart))$/i.test(normalized)
    ) {
      const cuisine = cuisineFromText(normalized) ?? llmIntent?.cuisine ?? undefined;
      if (cuisine) {
        const search = await callMcpTool(token, 'search_restaurants', { cuisine, max_eta: 60 });
        emitTool(search.call);
      } else {
        const maxPrice = llmIntent?.max_price ?? extractMaxPrice(normalized);
        const spicy = /\bspicy\b/i.test(normalized);
        const dessert = /\bdessert\b/i.test(normalized);
        if (!dishTerms.length && maxPrice === undefined && !spicy && !dessert) {
          return {
            reply: 'What exact dish would you like me to look for? I will not add a dish unless it matches your request.',
            cartChanged: false,
          };
        }
        const search = await callMcpTool(token, 'search_restaurants', {
          dish_terms: dishTerms.length ? dishTerms : undefined,
          max_price: maxPrice,
          max_eta: 60,
        });
        emitTool(search.call);

        const restaurants = (search.call.result as Array<Record<string, unknown>>) ?? [];
        let addedDish = false;
        for (const restaurant of restaurants.slice(0, 12)) {
          const menu = await callMcpTool(token, 'get_menu', {
            restaurant_id: String(restaurant.id),
          });
          emitTool(menu.call);
          const menuResult = menu.call.result as {
            dishes?: Array<Record<string, unknown>>;
          };
          const dish = menuResult.dishes?.find((item) => {
            const price = Number(item.price);
            const name = String(item.name).toLowerCase();
            if (dishTerms.some((term) => !name.includes(term))) return false;
            if (maxPrice && price > maxPrice) return false;
            if (spicy && Number(item.spice_level) < 3) return false;
            if (dessert && !/cake|dessert|sweet|kulfi|ice cream|gulab|jamun|mithai/i.test(String(item.name))) return false;
            return true;
          });
          if (dish) {
            state.lastDishId = String(dish.id);
            const add = await callMcpTool(token, 'add_to_cart', {
              dish_id: dish.id,
              quantity: 1,
            });
            emitTool(add.call);
            const addResult = add.call.result as Record<string, unknown>;
            if (addResult.error) {
              return { reply: String(addResult.error), cartChanged: false };
            }
            cartChanged = true;
            addedDish = true;
            break;
          }
        }
        if (!addedDish) {
          if (dishTerms.includes('naan')) {
            return {
              reply: 'Naan is not available in the menu for your city. I did not add anything. Would you like me to look for a paneer dish instead?',
              cartChanged: false,
            };
          }
          if (dishTerms.length) {
            return {
              reply: `I could not find a menu item matching ${dishTerms.join(' and ')} and your profile settings. I did not add anything.`,
              cartChanged: false,
            };
          }
          return {
            reply: 'I could not find a dish matching those filters. I did not add anything.',
            cartChanged: false,
          };
        }
      }
    }

    return previewForConfirmation(token, state, emitTool, '', true);
  }

  const search = await callMcpTool(token, 'search_restaurants', {
    cuisine: cuisineFromText(normalized),
    max_eta: 60,
  });
  emitTool(search.call);
  return {
    reply: 'I found matching restaurants. Tell me a dish or cuisine to add from the menu.',
    cartChanged: false,
  };
}

export async function processAgentMessage(
  prisma: PrismaClient,
  userId: string,
  token: string,
  message: string,
  emitTool: (call: ToolCall) => void,
  language?: 'en' | 'hinglish',
): Promise<{ reply: string; cartChanged: boolean }> {
  const normalized = normalizeHinglishMessage(message);
  const state = await loadAgentState(prisma, userId);
  let llmIntent: OllamaIntent | undefined;
  if (
    process.env.OLLAMA_MODEL &&
    !/^(?:yes|yep|confirm|place it|go ahead|no|cancel|don.?t place|stop)\b/i.test(normalized) &&
    !/^(?:show|view|track|cancel)\b/i.test(normalized)
  ) {
    try {
      llmIntent = await interpretAgentIntent(normalized);
    } catch (error) {
      console.warn(
        `Optional Ollama intent interpretation failed; using deterministic Genie behavior: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  const result = await processAgentMessageEnglish(token, normalized, emitTool, state, llmIntent)
    .finally(() => saveAgentState(prisma, userId, state));
  const responseLanguage = language ?? (isHinglishMessage(message) ? 'hinglish' : 'en');
  return responseLanguage === 'hinglish'
    ? { ...result, reply: toHinglishReply(result.reply) }
    : result;
}
