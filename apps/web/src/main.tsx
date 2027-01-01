import React, { useEffect, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import './styles.css';

type ChatMessage = { role: 'assistant' | 'user'; text: string };
type ToolCall = { name: string; arguments: Record<string, unknown>; result: unknown };
type Cart = {
  items: Array<{ dish_id: string; name: string; quantity: number; unit_price: number; subtotal: number }>;
  total: number;
};
type ChatLanguage = 'auto' | 'en' | 'hinglish';
type VoiceRecognitionResult = ArrayLike<{ transcript: string }> & { isFinal: boolean };
type VoiceRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: { resultIndex: number; results: ArrayLike<VoiceRecognitionResult> }) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};
type VoiceRecognitionWindow = Window & {
  SpeechRecognition?: new () => VoiceRecognition;
  webkitSpeechRecognition?: new () => VoiceRecognition;
};
type Profile = {
  email: string;
  address: string;
  latitude: number | null;
  longitude: number | null;
  diet: 'veg' | 'eggetarian' | 'jain' | 'nonveg';
  city: string;
  budget: number;
  allergens: string[];
};

const cities = ['Bengaluru', 'Mumbai', 'Delhi', 'Hyderabad', 'Chennai', 'Pune'];

function containsHinglish(text: string): boolean {
  return /[\u0900-\u097f]|\b(?:mujhe|aap|mera|meri|mere|chahiye|karo|kardo|mangao|manga|dikhao|hatao|nikalo|khau|khaun|haan|nahi|batao|kya|hai|ho gaya)\b/i
    .test(text);
}

function App() {
  const [token, setToken] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [authMode, setAuthMode] = useState<'signup' | 'login'>('signup');
  const [authError, setAuthError] = useState('');
  const [profile, setProfile] = useState<Profile | null>(null);
  const [profileDraft, setProfileDraft] = useState<Profile | null>(null);
  const [draft, setDraft] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([
    { role: 'assistant', text: 'Tell me what you would like to eat.' },
  ]);
  const [toolCalls, setToolCalls] = useState<ToolCall[]>([]);
  const [cart, setCart] = useState<Cart>({ items: [], total: 0 });
  const [cartError, setCartError] = useState('');
  const [busy, setBusy] = useState(false);
  const [profileEditing, setProfileEditing] = useState(false);
  const [responseLanguage, setResponseLanguage] = useState<ChatLanguage>('auto');
  const [streamLanguage, setStreamLanguage] = useState<'en' | 'hinglish'>('en');
  const [speakReplies, setSpeakReplies] = useState(false);
  const [speechError, setSpeechError] = useState('');
  const [voiceError, setVoiceError] = useState('');
  const [recording, setRecording] = useState(false);
  const [trackingError, setTrackingError] = useState('');
  const [isOnline, setIsOnline] = useState(() => navigator.onLine);
  const messagesRef = useRef<HTMLDivElement>(null);
  const followMessagesRef = useRef(true);
  const lastOrderStatusesRef = useRef(new Map<string, string>());
  const voiceRecognitionRef = useRef<VoiceRecognition | null>(null);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  function speak(text: string, language: ChatLanguage = responseLanguage) {
    if (!('speechSynthesis' in window)) {
      setSpeechError('Speech output is not available in this browser.');
      return;
    }
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = language === 'hinglish' ||
      language === 'auto' && containsHinglish(text)
      ? 'hi-IN'
      : 'en-IN';
    window.speechSynthesis.speak(utterance);
  }

  function startVoiceRecording() {
    if (recording) return;
    const browserWindow = window as VoiceRecognitionWindow;
    const Recognition = browserWindow.SpeechRecognition ?? browserWindow.webkitSpeechRecognition;
    if (!Recognition) {
      setVoiceError('Speech recognition is not supported in this browser. Try a recent version of Chrome or Edge.');
      return;
    }

    setVoiceError('');
    try {
      const recognition = new Recognition();
      recognition.lang = responseLanguage === 'hinglish' ? 'hi-IN' : 'en-IN';
      recognition.continuous = false;
      recognition.interimResults = false;
      recognition.onresult = (event) => {
        if (voiceRecognitionRef.current !== recognition) return;
        const transcript = Array.from(
          { length: event.results.length - event.resultIndex },
          (_, index) => event.results[event.resultIndex + index],
        )
          .filter((result) => result.isFinal)
          .map((result) => result[0]?.transcript.trim())
          .filter((text): text is string => Boolean(text))
          .join(' ');
        if (transcript) {
          setDraft((current) => [current.trim(), transcript].filter(Boolean).join(' '));
        }
      };
      recognition.onerror = (event) => {
        if (voiceRecognitionRef.current !== recognition) return;
        voiceRecognitionRef.current = null;
        setRecording(false);
        if (event.error === 'aborted') return;
        setVoiceError(event.error === 'no-speech'
          ? 'No speech was detected. Try speaking again.'
          : event.error === 'not-allowed' || event.error === 'service-not-allowed'
            ? 'Microphone access was denied. Allow microphone access and try again.'
            : `Speech recognition failed (${event.error}). Please try again.`);
      };
      recognition.onend = () => {
        if (voiceRecognitionRef.current !== recognition) return;
        voiceRecognitionRef.current = null;
        setRecording(false);
      };
      voiceRecognitionRef.current = recognition;
      recognition.start();
      setRecording(true);
    } catch {
      voiceRecognitionRef.current = null;
      setRecording(false);
      setVoiceError('Could not start speech recognition. Check microphone access and try again.');
    }
  }

  function stopVoiceRecording() {
    voiceRecognitionRef.current?.stop();
  }

  async function loadProfile(currentToken: string) {
    const response = await fetch('/api/profile', {
      headers: { Authorization: `Bearer ${currentToken}` },
    });
    if (!response.ok) throw new Error('Could not load your profile.');
    const data = (await response.json()) as Profile;
    setProfile(data);
    setProfileDraft(data);
  }

  async function authenticate(event: React.FormEvent) {
    event.preventDefault();
    setAuthError('');
    const url = authMode === 'signup' ? '/api/auth/signup' : '/api/auth/login';
    const payload = authMode === 'signup'
      ? {
          email,
          password,
          diet: profileDraft?.diet ?? 'veg',
          allergens: profileDraft?.allergens ?? [],
          city: profileDraft?.city ?? 'Bengaluru',
          budget: profileDraft?.budget ?? 1500,
          address: profileDraft?.address || undefined,
          latitude: profileDraft?.latitude ?? undefined,
          longitude: profileDraft?.longitude ?? undefined,
        }
      : { email, password };
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'Authentication failed.');
      setToken(result.token);
      await loadProfile(result.token);
      setMessages([{ role: 'assistant', text: 'Welcome! What would you like to eat?' }]);
      setToolCalls([]);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : 'Authentication failed.');
    }
  }

  async function logout() {
    const recognition = voiceRecognitionRef.current;
    voiceRecognitionRef.current = null;
    recognition?.stop();
    window.speechSynthesis?.cancel();
    if (token) {
      await fetch('/api/auth/logout', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
    }
    setToken('');
    setProfile(null);
    setProfileDraft(null);
    setCart({ items: [], total: 0 });
    setPassword('');
  }

  async function saveProfile(event: React.FormEvent) {
    event.preventDefault();
    if (!token || !profileDraft) return;
    const response = await fetch('/api/profile', {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(profileDraft),
    });
    const result = await response.json();
    if (!response.ok) {
      setAuthError(result.error ?? 'Could not save profile.');
      return;
    }
    setProfile(result);
    setProfileDraft(result);
    setProfileEditing(false);
    setAuthError('');
  }

  async function refreshCart() {
    if (!token) return;
    const response = await fetch('/api/cart', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (response.ok) setCart(await response.json());
  }

  async function removeCartItem(dishId: string) {
    setCartError('');
    try {
      const response = await fetch(`/api/cart/items/${encodeURIComponent(dishId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? 'Could not remove this item.');
      await refreshCart();
    } catch (error) {
      setCartError(error instanceof Error ? error.message : 'Could not remove this item.');
    }
  }

  useEffect(() => {
    void refreshCart();
  }, [token]);

  useEffect(() => {
    if (responseLanguage !== 'auto') setStreamLanguage(responseLanguage);
  }, [responseLanguage]);

  useEffect(() => {
    if (!token) {
      lastOrderStatusesRef.current.clear();
      setTrackingError('');
      return;
    }

    const controller = new AbortController();
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const connect = async () => {
      while (!disposed) {
        try {
          const response = await fetch(
            `/api/orders/stream?language=${streamLanguage}`,
            {
              headers: { Authorization: `Bearer ${token}` },
              signal: controller.signal,
            },
          );
          if (!response.ok || !response.body) {
            throw new Error('Live order tracking could not connect.');
          }
          setTrackingError('');
          const reader = response.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (!disposed) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const parts = buffer.split('\n\n');
            buffer = parts.pop() ?? '';
            for (const part of parts) {
              if (!part.startsWith('data: ')) continue;
              const payload = part.slice(6);
              const event = JSON.parse(payload) as
                | { type: 'order_update'; order_id: string; status: string; message: string }
                | { type: 'tracking_error'; message: string };
              if (event.type === 'tracking_error') {
                setTrackingError(event.message);
              } else if (lastOrderStatusesRef.current.get(event.order_id) !== event.status) {
                lastOrderStatusesRef.current.set(event.order_id, event.status);
                setMessages((current) => [...current, { role: 'assistant', text: event.message }]);
                if (speakReplies) speak(event.message, streamLanguage);
              }
            }
          }
        } catch (error) {
          if (disposed) break;
          setTrackingError(error instanceof Error ? error.message : 'Live order tracking disconnected.');
        }
        if (!disposed) {
          await new Promise<void>((resolve) => {
            retryTimer = setTimeout(resolve, 3000);
          });
        }
      }
    };
    void connect();
    return () => {
      disposed = true;
      controller.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [token, streamLanguage, speakReplies]);

  useEffect(() => {
    const messagesElement = messagesRef.current;
    if (messagesElement && followMessagesRef.current) {
      messagesElement.scrollTo({ top: messagesElement.scrollHeight, behavior: 'auto' });
    }
  }, [messages, toolCalls]);

  async function submitMessage(event: React.FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !token || busy || recording) return;
    setStreamLanguage(responseLanguage === 'hinglish' ||
      responseLanguage === 'auto' && containsHinglish(text)
      ? 'hinglish'
      : 'en');
    setDraft('');
    setBusy(true);
    setMessages((current) => [...current, { role: 'user', text }]);

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          message: text,
          language: responseLanguage === 'auto' ? undefined : responseLanguage,
        }),
      });
      if (!response.ok || !response.body) throw new Error('I could not reach the ordering service.');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() ?? '';
        for (const part of parts) {
          if (!part.startsWith('data: ')) continue;
          const payload = part.slice(6);
          if (payload === '[DONE]') continue;
          const event = JSON.parse(payload) as
            | { type: 'tool'; call: ToolCall }
            | { type: 'message'; message: string }
            | { type: 'cart_changed'; value: boolean }
            | { type: 'error'; message: string };
          if (event.type === 'tool') {
            setToolCalls((current) => [...current, event.call]);
          } else if (event.type === 'message') {
            setMessages((current) => [...current, { role: 'assistant', text: event.message }]);
            if (speakReplies) speak(event.message);
          } else if (event.type === 'cart_changed' && event.value) {
            await refreshCart();
          } else if (event.type === 'error') {
            setMessages((current) => [...current, { role: 'assistant', text: event.message }]);
          }
        }
      }
      await refreshCart();
    } catch (error) {
      setMessages((current) => [
        ...current,
        { role: 'assistant', text: error instanceof Error ? error.message : 'Chat request failed.' },
      ]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="app">
      <a className="skip-link" href="#main-content">Skip to main content</a>
      {!isOnline && (
        <div className="offline-banner" role="alert">
          You are offline. Messages and order updates will resume when your connection returns.
        </div>
      )}
      <section className="chat-shell" id="main-content">
        <header className="app-header">
          <div className="brand-lockup">
            <div className="brand-mark" aria-hidden="true">
              <span />
              <span />
            </div>
            <div>
              <p className="eyebrow">TWIGGY <span>×</span> GENIE</p>
              <h1>{token ? 'What can I get you?' : 'Food, figured out.'}</h1>
            </div>
          </div>
          {token && (
            <div className="header-actions">
              <span className="header-email">{profile?.email}</span>
              <button className="token-button secondary" type="button" onClick={() => void logout()}>
                Log out
              </button>
            </div>
          )}
        </header>

        {!token ? (
          <div className="auth-layout">
            <section className="auth-promo">
              <div className="promo-kicker"><span /> YOUR PERSONAL FOOD COPILOT</div>
              <div className="food-art" aria-hidden="true">
                <div className="food-art-ring">
                  <div className="food-art-plate">
                    <span className="food-art-center" />
                    <span className="food-leaf leaf-one" />
                    <span className="food-leaf leaf-two" />
                    <span className="food-leaf leaf-three" />
                    <span className="food-dot dot-one" />
                    <span className="food-dot dot-two" />
                    <span className="food-dot dot-three" />
                  </div>
                </div>
                <span className="art-tag art-tag-top">MADE FOR YOU <b>✳</b></span>
                <span className="art-tag art-tag-bottom">FRESH IDEAS, ZERO GUESSWORK</span>
              </div>
              <h2>Cravings meet<br /><em>good instincts.</em></h2>
              <p>Tell Genie what sounds good. It remembers your preferences and finds a meal that fits.</p>
              <div className="promo-facts">
                <div><strong>120<span>+</span></strong><small>local kitchens</small></div>
                <div><strong>3k</strong><small>dishes to explore</small></div>
                <div><strong>1:1</strong><small>made for your table</small></div>
              </div>
            </section>

          <form className="auth-form" onSubmit={authenticate}>
            <div className="form-heading">
              <span className="form-overline">WELCOME TO THE TABLE</span>
              <h2>{authMode === 'signup' ? 'Get started' : 'Good to see you'}</h2>
              <p>{authMode === 'signup' ? 'Create an account to make it personal.' : 'Sign in to pick up where you left off.'}</p>
            </div>
            <div className="auth-modes" aria-label="Account access">
              <button
                className={authMode === 'login' ? 'selected' : ''}
                type="button"
                aria-pressed={authMode === 'login'}
                onClick={() => {
                  setAuthMode('login');
                  setAuthError('');
                }}
              >
                Sign in
              </button>
              <button
                className={authMode === 'signup' ? 'selected' : ''}
                type="button"
                aria-pressed={authMode === 'signup'}
                onClick={() => {
                  setAuthMode('signup');
                  setAuthError('');
                }}
              >
                Create account
              </button>
            </div>
            <label>
              Email
              <input type="email" required value={email} onChange={(event) => setEmail(event.target.value)} />
            </label>
            <label>
              Password
              <input
                type="password"
                minLength={authMode === 'signup' ? 8 : undefined}
                required
                value={password}
                onChange={(event) => setPassword(event.target.value)}
              />
            </label>
            {authMode === 'signup' && (
              <>
                <div className="profile-fields">
                  <label>
                    Diet
                    <select
                      value={profileDraft?.diet ?? 'veg'}
                      onChange={(event) => setProfileDraft((current) => ({
                        ...defaultProfile(),
                        ...current,
                        diet: event.target.value as Profile['diet'],
                      }))}
                    >
                      <option value="veg">Vegetarian</option>
                      <option value="eggetarian">Eggetarian</option>
                      <option value="jain">Jain</option>
                      <option value="nonveg">Non-vegetarian</option>
                    </select>
                  </label>
                  <label>
                    City
                    <select
                      value={profileDraft?.city ?? 'Bengaluru'}
                      onChange={(event) => setProfileDraft((current) => ({
                        ...defaultProfile(),
                        ...current,
                        city: event.target.value,
                      }))}
                    >
                      {cities.map((city) => <option key={city}>{city}</option>)}
                    </select>
                  </label>
                </div>
                <label>
                  Delivery address
                  <input
                    value={profileDraft?.address ?? ''}
                    onChange={(event) => setProfileDraft((current) => ({
                      ...defaultProfile(),
                      ...current,
                      address: event.target.value,
                    }))}
                    placeholder="Street address"
                  />
                </label>
                <label>
                  Allergens <span className="hint">(comma-separated)</span>
                  <input
                    value={(profileDraft?.allergens ?? []).join(', ')}
                    onChange={(event) => setProfileDraft((current) => ({
                      ...defaultProfile(),
                      ...current,
                      allergens: event.target.value.split(',').map((item) => item.trim()).filter(Boolean),
                    }))}
                    placeholder="peanut, dairy"
                  />
                </label>
                <div className="profile-fields">
                  <label>
                    Budget (₹)
                    <input
                      type="number"
                      min="1"
                      value={profileDraft?.budget ?? 1500}
                      onChange={(event) => setProfileDraft((current) => ({
                        ...defaultProfile(),
                        ...current,
                        budget: Number(event.target.value),
                      }))}
                    />
                  </label>
                  <label>
                    Coordinates <span className="hint">(optional, lat then lng)</span>
                    <input
                      value={profileDraft?.latitude != null && profileDraft.longitude != null
                        ? `${profileDraft.latitude}, ${profileDraft.longitude}`
                        : ''}
                      onChange={(event) => {
                        const [lat, lng] = event.target.value.split(',').map((part) => Number(part.trim()));
                        const valid = event.target.value.includes(',') && Number.isFinite(lat) && Number.isFinite(lng);
                        setProfileDraft((current) => ({
                          ...defaultProfile(),
                          ...current,
                          latitude: valid ? lat : null,
                          longitude: valid ? lng : null,
                        }));
                      }}
                      placeholder="12.9716, 77.5946"
                    />
                  </label>
                </div>
              </>
            )}
            {authError && <p className="form-error">{authError}</p>}
            <button className="auth-submit" type="submit">
              {authMode === 'signup' ? 'Sign up' : 'Sign in'}
            </button>
            <p className="auth-note">Accounts are saved locally. Passwords are stored as salted hashes, not plain text.</p>
          </form>
          </div>
        ) : (
          <div className="chat-layout">
            <div className="conversation">
              <div className="conversation-heading">
                <div>
                  <span className="section-kicker">YOUR PERSONAL FOOD COPILOT</span>
                  <h2>Let’s find your next favorite.</h2>
                </div>
                <span className="ready-pill"><i /> READY WHEN YOU ARE</span>
              </div>
              <div
                className="messages"
                ref={messagesRef}
                aria-live="polite"
                onScroll={(event) => {
                  const element = event.currentTarget;
                  followMessagesRef.current =
                    element.scrollHeight - element.scrollTop - element.clientHeight < 64;
                }}
              >
                {messages.map((message, index) => (
                  <div className={`message ${message.role}`} key={index}>{message.text}</div>
                ))}
                {busy && <div className="message assistant typing">Genie is checking the menu...</div>}
              </div>
              <div className="chat-preferences">
                <label>
                  Reply language
                  <select
                    value={responseLanguage}
                    onChange={(event) => setResponseLanguage(event.target.value as ChatLanguage)}
                  >
                    <option value="auto">Auto-detect</option>
                    <option value="en">English</option>
                    <option value="hinglish">Hinglish</option>
                  </select>
                </label>
                <button
                  className={`voice-toggle ${speakReplies ? 'active' : ''}`}
                  type="button"
                  aria-pressed={speakReplies}
                  onClick={() => setSpeakReplies((enabled) => !enabled)}
                >
                  Voice replies: {speakReplies ? 'On' : 'Off'}
                </button>
                {trackingError && <span className="form-error" role="status">{trackingError}</span>}
                {speechError && <span className="form-error" role="status">{speechError}</span>}
                {voiceError && <span className="form-error" role="status">{voiceError}</span>}
                <span className="dictation-hint">
                  Speech recognition adds your words to the composer for review.
                </span>
              </div>
              <form className="composer" onSubmit={submitMessage}>
                <input
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  aria-label="Message Genie"
                  placeholder={responseLanguage === 'hinglish' ||
                    responseLanguage === 'auto' && streamLanguage === 'hinglish'
                    ? 'Try: Mujhe paneer dosa chahiye'
                    : 'Try: order chicken biryani for two'}
                  disabled={busy || recording}
                />
                <button
                  className={`voice-input-button ${recording ? 'active' : ''}`}
                  type="button"
                  disabled={busy}
                  onClick={recording ? stopVoiceRecording : () => void startVoiceRecording()}
                  aria-label={recording ? 'Stop voice recording' : 'Record a voice message'}
                >
                  {recording ? 'Stop' : 'Mic'}
                </button>
                <button
                  type="submit"
                  disabled={busy || recording}
                >
                  Send
                </button>
              </form>
            </div>

            <aside className="cart-panel">
              <div className="cart-panel-topline">
                <span className="section-kicker">YOUR ORDER</span>
                <span className="cart-count">{cart.items.length} {cart.items.length === 1 ? 'ITEM' : 'ITEMS'}</span>
              </div>
              <div className="cart-heading">
                <h2>Your cart</h2>
                <strong>₹{cart.total}</strong>
              </div>
              {cart.items.length === 0 ? (
                <p className="empty">No dishes yet.</p>
              ) : (
                <div className="cart-items">
                  {cart.items.map((item) => (
                    <div className="cart-item" key={item.dish_id}>
                      <div><b>{item.name}</b><span>Qty {item.quantity}</span></div>
                      <strong>₹{item.subtotal}</strong>
                      <button
                        className="remove-cart-item"
                        type="button"
                        aria-label={`Remove ${item.name} from cart`}
                        onClick={() => void removeCartItem(item.dish_id)}
                      >
                        Remove
                      </button>
                    </div>
                  ))}
                </div>
              )}
              {cartError && <p className="form-error" role="alert">{cartError}</p>}

              <div className="profile-summary">
                <div className="cart-heading">
                  <h3>Profile</h3>
                  <button className="text-button compact" type="button" onClick={() => setProfileEditing(!profileEditing)}>
                    {profileEditing ? 'Close' : 'Edit'}
                  </button>
                </div>
                {profile && <p>{profile.diet} · {profile.city} · ₹{profile.budget} budget</p>}
                {!profileEditing && profile && <p className="hint">{profile.address || 'No delivery address set'}</p>}
                {profileEditing && profileDraft && (
                  <form className="profile-editor" onSubmit={saveProfile}>
                    <label>
                      Diet
                      <select
                        value={profileDraft.diet}
                        onChange={(event) => setProfileDraft({ ...profileDraft, diet: event.target.value as Profile['diet'] })}
                      >
                        <option value="veg">Vegetarian</option>
                        <option value="eggetarian">Eggetarian</option>
                        <option value="jain">Jain</option>
                        <option value="nonveg">Non-vegetarian</option>
                      </select>
                    </label>
                    <label>
                      City
                      <select value={profileDraft.city} onChange={(event) => setProfileDraft({ ...profileDraft, city: event.target.value })}>
                        {cities.map((city) => <option key={city}>{city}</option>)}
                      </select>
                    </label>
                    <label>
                      Address
                      <input value={profileDraft.address ?? ''} onChange={(event) => setProfileDraft({ ...profileDraft, address: event.target.value })} />
                    </label>
                    <label>
                      Allergens
                      <input
                        value={profileDraft.allergens.join(', ')}
                        onChange={(event) => setProfileDraft({
                          ...profileDraft,
                          allergens: event.target.value.split(',').map((item) => item.trim()).filter(Boolean),
                        })}
                      />
                    </label>
                    <label>
                      Budget (₹)
                      <input type="number" min="1" value={profileDraft.budget} onChange={(event) => setProfileDraft({ ...profileDraft, budget: Number(event.target.value) })} />
                    </label>
                    <label>
                      Coordinates
                      <input
                        value={profileDraft.latitude != null && profileDraft.longitude != null ? `${profileDraft.latitude}, ${profileDraft.longitude}` : ''}
                        placeholder="12.9716, 77.5946"
                        onChange={(event) => {
                          const [lat, lng] = event.target.value.split(',').map((part) => Number(part.trim()));
                          const valid = event.target.value.includes(',') && Number.isFinite(lat) && Number.isFinite(lng);
                          setProfileDraft({
                            ...profileDraft,
                            latitude: valid ? lat : null,
                            longitude: valid ? lng : null,
                          });
                        }}
                      />
                    </label>
                    <button className="auth-submit" type="submit">Save profile</button>
                    {authError && <p className="form-error">{authError}</p>}
                  </form>
                )}
              </div>

              <div className="tools">
                <h3>Visible MCP calls</h3>
                {toolCalls.length === 0 ? (
                  <p className="empty">No tools called yet.</p>
                ) : (
                  toolCalls.slice(-6).map((call, index) => (
                    <details key={`${call.name}-${index}`}>
                      <summary>{call.name}</summary>
                      <pre>{JSON.stringify(call, null, 2)}</pre>
                    </details>
                  ))
                )}
              </div>
            </aside>
          </div>
        )}
      </section>
    </main>
  );
}

function defaultProfile(): Profile {
  return {
    email: '',
    address: '',
    latitude: null,
    longitude: null,
    diet: 'veg',
    city: 'Bengaluru',
    budget: 1500,
    allergens: [],
  };
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode><App /></React.StrictMode>,
);
