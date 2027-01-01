import { describe, expect, it } from 'vitest';
import {
  extractDishTerms,
  isHinglishMessage,
  isMealSuggestionRequest,
  isOrderMemoryRequest,
  matchesBiryaniRequest,
  normalizeHinglishMessage,
  parsePersistedAgentState,
  quantityFromText,
  requestedMealPeriod,
  serializeAgentState,
  toHinglishReply,
} from './agent.js';
import { parseOllamaIntentContent } from './ollama.js';

describe('Ollama intent parsing', () => {
  it('accepts a structured order intent', () => {
    expect(parseOllamaIntentContent(JSON.stringify({
      action: 'order',
      dish_terms: ['paneer', 'biryani'],
      cuisine: null,
      max_price: null,
      clarification_question: null,
    }))).toEqual({
      action: 'order',
      dish_terms: ['paneer', 'biryani'],
      cuisine: null,
      max_price: null,
      clarification_question: null,
    });
  });

  it('rejects malformed and ambiguous clarification intents', () => {
    expect(() => parseOllamaIntentContent('not-json')).toThrow('invalid JSON');
    expect(() => parseOllamaIntentContent(JSON.stringify({
      action: 'clarify',
      dish_terms: [],
      cuisine: null,
      max_price: null,
      clarification_question: 'Which dish should I add?',
    }))).not.toThrow();
    expect(() => parseOllamaIntentContent(JSON.stringify({
      action: 'clarify',
      dish_terms: [],
      cuisine: null,
      max_price: null,
      clarification_question: null,
    }))).toThrow('invalid chat intent');
  });
});

describe('biryani request matching', () => {
  it('recognizes common spellings and plural requests', () => {
    expect(matchesBiryaniRequest('chicken biryani for two', 'Chicken Biryani')).toBe(true);
    expect(matchesBiryaniRequest('chicken biriyani for two', 'Chicken Biryani')).toBe(true);
    expect(matchesBiryaniRequest('order 10 paneer biryanis', 'Paneer Biryani')).toBe(true);
  });

  it('does not substitute a vegetarian biryani for an explicit chicken request', () => {
    expect(matchesBiryaniRequest('chicken biriyani', 'Vegetable Biryani')).toBe(false);
  });

  it('allows a vegetarian match when chicken was not requested', () => {
    expect(matchesBiryaniRequest('biryani for two', 'Vegetable Biryani')).toBe(true);
  });
});

describe('requested dish terms', () => {
  it('normalizes common paneer spelling and keeps all requested items', () => {
    expect(extractDishTerms('order naan and panner')).toEqual(['naan', 'paneer']);
    expect(extractDishTerms('order 10 paneer biryanis')).toEqual(['paneer', 'biryani']);
  });
});

describe('requested quantities', () => {
  it('parses larger explicit quantities without treating price limits as quantities', () => {
    expect(quantityFromText('order 10 paneer biryanis for the office')).toBe(10);
    expect(quantityFromText('chicken biryani for two')).toBe(2);
    expect(quantityFromText('order spicy biryani under 300')).toBe(1);
  });

  it('rejects quantities above the cart limit instead of silently reducing them', () => {
    expect(() => quantityFromText('order 51 paneer biryanis')).toThrow(
      'Quantity must be between 1 and 50.',
    );
  });
});

describe('personalized suggestions and order memory requests', () => {
  it('recognizes time-of-day suggestions and the requested meal period', () => {
    expect(isMealSuggestionRequest('What should I eat for lunch?')).toBe(true);
    expect(requestedMealPeriod('Suggest something for dinner')).toBe('dinner');
    expect(requestedMealPeriod('Suggest something now')).toBeUndefined();
    expect(isMealSuggestionRequest('Order chicken biryani')).toBe(false);
  });

  it('recognizes past-order memory requests without turning them into orders', () => {
    expect(isOrderMemoryRequest('What is my usual from Meghana’s?')).toBe(true);
    expect(isOrderMemoryRequest('Show my past orders')).toBe(true);
    expect(isOrderMemoryRequest('Order paneer butter masala')).toBe(false);
  });
});

describe('Hinglish chat input and replies', () => {
  it('normalizes common spoken and typed Hinglish requests without changing dish names', () => {
    expect(normalizeHinglishMessage('Mujhe paneer dosa chahiye')).toBe('order paneer dosa');
    expect(normalizeHinglishMessage('cart se dosa hatao')).toBe('remove dosa from cart');
    expect(normalizeHinglishMessage('हाँ')).toBe('yes');
    expect(normalizeHinglishMessage('मुझे चिकन बिरयानी चाहिए')).toBe('order chicken biryani');
    expect(normalizeHinglishMessage('कार्ट से पनीर हटाओ')).toBe('remove paneer from cart');
    expect(normalizeHinglishMessage('cancel order')).toBe('cancel order');
    expect(normalizeHinglishMessage('order cancel karo')).toBe('cancel order');
    expect(normalizeHinglishMessage('haan mujhe dosa chahiye')).toBe('order dosa');
  });

  it('detects Hinglish and localizes key ordering responses', () => {
    expect(isHinglishMessage('Mujhe dosa chahiye')).toBe(true);
    expect(isHinglishMessage('Please order a dosa')).toBe(false);
    expect(toHinglishReply('Order placed successfully. Order TG123 is PLACED; estimated ETA is 20 minutes.'))
      .toContain('Order successfully place ho gaya.');
    expect(toHinglishReply('Order placed successfully. Order TG123 is PLACED; estimated ETA is 20 minutes.'))
      .toContain('Order TG123 ka status PLACED hai;');
    expect(toHinglishReply('Your previous checkout needs a fresh confirmation.'))
      .toContain('Aapke pichhle checkout ke liye nayi confirmation chahiye.');
  });
});

describe('persisted conversation state', () => {
  it('persists conversation context without storing the raw confirmation ID', () => {
    const serialized = serializeAgentState({
      pendingConfirmationId: 'short-lived-confirmation',
      pendingExtraConfirmation: true,
      extraConfirmationAsked: false,
      lastDishId: 'D0001',
      lastOrderId: 'O0001',
      pendingPreview: true,
    });

    expect(serialized).not.toContain('short-lived-confirmation');
    expect(parsePersistedAgentState(serialized)).toEqual({
      pendingExtraConfirmation: true,
      extraConfirmationAsked: false,
      lastDishId: 'D0001',
      lastOrderId: 'O0001',
      pendingPreview: true,
    });
  });

  it('rejects malformed persisted conversation state', () => {
    expect(() => parsePersistedAgentState('not-json')).toThrow('invalid JSON');
    expect(() => parsePersistedAgentState('{"pendingPreview":"yes"}')).toThrow('invalid shape');
  });
});
