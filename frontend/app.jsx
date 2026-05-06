const { useState, useEffect, useRef } = React;

function App() {
    const myClientId = useRef(Math.random().toString(36).substr(2, 9)).current;
    
    // Core State
    const [messages, setMessages] = useState([]);
    const [dialogs, setDialogs] = useState([]);
    const [inputValue, setInputValue] = useState("");
    const [recipient, setRecipient] = useState("");
    const [sidebarActive, setSidebarActive] = useState("");
    
    // UI & Media State
    const [isRecording, setIsRecording] = useState(false);
    const [recordingTime, setRecordingTime] = useState(0);
    const [callState, setCallState] = useState({ 
        isActive: false, 
        targetName: "", 
        targetId: null,
        status: "", 
        isIncoming: false,
        isMuted: false,
        isSpeaker: false,
        isOnHold: false
    });
    const [callTimer, setCallTimer] = useState(0);
    const [wsStatus, setWsStatus] = useState("Connecting...");
    const [searchTerm, setSearchTerm] = useState("");
    const [searchResults, setSearchResults] = useState([]);
    const [isSearching, setIsSearching] = useState(false);
    
    // Refs
    const activeChatRef = useRef(null);
    const sidebarActiveRef = useRef(null);
    const messagesEndRef = useRef(null);
    const wsRef = useRef(null);
    const audioCtxRef = useRef(null);
    const mediaRecorderRef = useRef(null);
    const callTimerRef = useRef(null);
    const nextStartTimeRef = useRef(0);
    const audioStreamRef = useRef(null);

    // ==========================================
    // AUDIO ENGINE (ULTRA LOW LATENCY)
    // ==========================================
    const handleIncomingAudio = (base64Data) => {
        if (callState.isOnHold) return;
        
        if (!audioCtxRef.current) {
            audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
            nextStartTimeRef.current = audioCtxRef.current.currentTime;
        }
        if (audioCtxRef.current.state === 'suspended') audioCtxRef.current.resume();

        const binaryString = window.atob(base64Data);
        const bytes = new Uint8Array(binaryString.length);
        for (let i = 0; i < binaryString.length; i++) bytes[i] = binaryString.charCodeAt(i);

        const pcmData = new Int16Array(bytes.buffer);
        const floatData = new Float32Array(pcmData.length);
        for (let i = 0; i < pcmData.length; i++) floatData[i] = pcmData[i] / 32768.0;

        const buffer = audioCtxRef.current.createBuffer(2, floatData.length / 2, 48000);
        buffer.getChannelData(0).set(floatData.filter((_, i) => i % 2 === 0));
        buffer.getChannelData(1).set(floatData.filter((_, i) => i % 2 === 1));

        const source = audioCtxRef.current.createBufferSource();
        source.buffer = buffer;
        source.connect(audioCtxRef.current.destination);

        let startTime = nextStartTimeRef.current;
        if (startTime < audioCtxRef.current.currentTime || startTime > audioCtxRef.current.currentTime + 0.1) {
            startTime = audioCtxRef.current.currentTime;
        }
        source.start(startTime);
        nextStartTimeRef.current = startTime + buffer.duration;
    };

    const startAudioStreaming = async () => {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            audioStreamRef.current = stream;
            
            if (!audioCtxRef.current) {
                audioCtxRef.current = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 48000 });
            }
            if (audioCtxRef.current.state === 'suspended') audioCtxRef.current.resume();
            
            const source = audioCtxRef.current.createMediaStreamSource(stream);
            const processor = audioCtxRef.current.createScriptProcessor(4096, 1, 1);
            
            processor.onaudioprocess = (e) => {
                if (callState.isMuted || callState.isOnHold) return;
                
                const input = e.inputBuffer.getChannelData(0);
                const pcm = new Int16Array(input.length);
                for (let i = 0; i < input.length; i++) {
                    let s = Math.max(-1, Math.min(1, input[i]));
                    pcm[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
                }
                if (wsRef.current?.readyState === WebSocket.OPEN) {
                    const uint8 = new Uint8Array(pcm.buffer);
                    let binary = '';
                    for (let j = 0; j < uint8.length; j++) binary += String.fromCharCode(uint8[j]);
                    wsRef.current.send(JSON.stringify({ type: 'audio-chunk', data: btoa(binary), chat_id: getTargetChatId() }));
                }
            };
            source.connect(processor);
            processor.connect(audioCtxRef.current.destination);
            mediaRecorderRef.current = { stop: () => { source.disconnect(); processor.disconnect(); stream.getTracks().forEach(t => t.stop()); } };
        } catch (e) { console.error("Mic Error:", e); }
    };

    // ==========================================
    // LIFECYCLE & SIGNALING
    // ==========================================
    useEffect(() => {
        fetch("/api/dialogs").then(r => r.json()).then(d => setDialogs(d.dialogs || []));
        
        const connect = () => {
            const ws = new WebSocket(`${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`);
            ws.onopen = () => setWsStatus("Online");
            ws.onclose = () => { setWsStatus("Disconnected"); setTimeout(connect, 3000); };
            ws.onmessage = (e) => {
                const msg = JSON.parse(e.data);
                if (msg.type === "new_message") {
                    console.log("DEBUG: New message received from backend:", msg);
                    
                    const activeId = String(getTargetChatIdFromRef() || "");
                    const incomingId = String(msg.chat_id || "");
                    
                    // Normalizing IDs (removing potential -100 prefix for matching)
                    const normActive = activeId.replace(/^-100/, "");
                    const normIncoming = incomingId.replace(/^-100/, "");

                    console.log(`Matching: ${normIncoming} vs ${normActive}`);
                    
                    if (normIncoming === normActive && normActive !== "") {
                        setMessages(p => {
                            // Avoid duplicates
                            if (p.some(m => m.text === msg.text && m.time === msg.time)) return p;
                            return [...p, { 
                                id: Date.now(), 
                                text: msg.text, 
                                time: msg.time, 
                                sender: msg.is_out ? "mine" : "theirs" 
                            }];
                        });
                    }
                    
                    // Always update sidebar
                    setDialogs(prev => {
                        const idx = prev.findIndex(d => String(d.id).replace(/^-100/, "") === normIncoming);
                        if (idx !== -1) {
                            const newDialogs = [...prev];
                            newDialogs[idx] = { 
                                ...newDialogs[idx], 
                                message: msg.text, 
                                time: msg.time, 
                                unread_count: msg.is_out ? 0 : (newDialogs[idx].unread_count + 1) 
                            };
                            const chat = newDialogs.splice(idx, 1)[0];
                            return [chat, ...newDialogs];
                        } else {
                            // New chat detected, refresh list
                            fetch("/api/dialogs").then(r => r.json()).then(d => setDialogs(d.dialogs || []));
                            return prev;
                        }
                    });
                }
 else if (msg.type === "audio-out") {
                    handleIncomingAudio(msg.data);
                } else if (msg.type === "call-offer") {
                    setCallState(prev => ({ 
                        ...prev, 
                        isActive: true, 
                        targetName: msg.caller, 
                        targetId: msg.chat_id,
                        status: "Incoming Call", 
                        isIncoming: true 
                    }));
                } else if (msg.type === "call-end" || msg.type === "call-reject") {
                    endCallLocal();
                }
            };
            wsRef.current = ws;
        };
        connect();
    }, []);

    useEffect(() => {
        const id = recipient || sidebarActive;
        if (id) fetch(`/api/messages?chat=${id}`).then(r => r.json()).then(d => setMessages(d.messages || []));
    }, [sidebarActive, recipient]);

    useEffect(() => { messagesEndRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages]);

    // Keep refs in sync with state for WebSocket handler
    useEffect(() => {
        activeChatRef.current = recipient;
        sidebarActiveRef.current = sidebarActive;
    }, [recipient, sidebarActive]);

    // ==========================================
    // CALL LOGIC
    // ==========================================
    const startCallTimer = () => {
        setCallTimer(0);
        clearInterval(callTimerRef.current);
        callTimerRef.current = setInterval(() => setCallTimer(p => p + 1), 1000);
    };

    const formatTimer = (s) => `${Math.floor(s/60).toString().padStart(2,'0')}:${(s%60).toString().padStart(2,'0')}`;

    const startCall = async () => {
        const target = getTargetChatId();
        if (!target) return;
        setCallState({ 
            isActive: true, 
            targetName: target, 
            status: "Calling...", 
            isIncoming: false,
            isMuted: false,
            isSpeaker: false,
            isOnHold: false
        });
        startAudioStreaming();
        fetch("/api/call", { method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify({ chat_id: target }) })
            .then(r => r.json()).then(d => { if(d.status==="success") startCallTimer(); });
    };

    const answerCall = async () => {
        const target = callState.targetId || callState.targetName;
        setCallState(p => ({ ...p, status: "Connected" }));
        startCallTimer();
        startAudioStreaming();
        fetch("/api/answer_call", { method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify({ chat_id: target }) });
    };

    const endCallLocal = () => {
        setCallState({ 
            isActive: false, 
            targetName: "", 
            status: "", 
            isIncoming: false,
            isMuted: false,
            isSpeaker: false,
            isOnHold: false
        });
        setCallTimer(0);
        clearInterval(callTimerRef.current);
        if (mediaRecorderRef.current) mediaRecorderRef.current.stop();
        if (audioStreamRef.current) audioStreamRef.current.getTracks().forEach(t => t.stop());
        if (audioCtxRef.current && audioCtxRef.current.state !== 'closed') audioCtxRef.current.suspend();
    };

    const declineCall = () => {
        const target = getTargetChatId();
        endCallLocal(); // Force UI to close immediately
        try {
            wsRef.current?.send(JSON.stringify({ type: 'call-reject', chat_id: target }));
            fetch("/api/hangup_call", { method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify({ chat_id: target }) });
        } catch (e) {}
    };

    const toggleMute = () => {
        setCallState(p => ({ ...p, isMuted: !p.isMuted }));
    };

    const toggleHold = () => {
        setCallState(p => ({ ...p, isOnHold: !p.isOnHold }));
    };

    const toggleSpeaker = () => {
        setCallState(p => ({ ...p, isSpeaker: !p.isSpeaker }));
    };

    const getTargetChatId = () => recipient || sidebarActive;
    const getTargetChatIdFromRef = () => activeChatRef.current || sidebarActiveRef.current;

    // ==========================================
    // SEARCH LOGIC
    // ==========================================
    const handleSearch = async (val) => {
        setSearchTerm(val);
        if (val.length < 2) {
            setIsSearching(false);
            setSearchResults([]);
            return;
        }
        setIsSearching(true);
        fetch(`/api/search_users?q=${val}`)
            .then(r => r.json())
            .then(d => setSearchResults(d.users || []));
    };

    // ==========================================
    // VOICE RECORDING LOGIC
    // ==========================================
    const startVoiceRecording = async () => {
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            const recorder = new MediaRecorder(stream);
            const chunks = [];
            recorder.ondataavailable = e => chunks.push(e.data);
            recorder.onstop = async () => {
                const blob = new Blob(chunks, { type: 'audio/ogg; codecs=opus' });
                uploadVoiceMessage(blob);
                stream.getTracks().forEach(t => t.stop());
            };
            recorder.start();
            mediaRecorderRef.current = recorder;
            setIsRecording(true);
            setRecordingTime(0);
            callTimerRef.current = setInterval(() => setRecordingTime(p => p + 1), 1000);
        } catch (e) { console.error("Recording Error:", e); }
    };

    const stopVoiceRecording = () => {
        if (mediaRecorderRef.current && isRecording) {
            mediaRecorderRef.current.stop();
            setIsRecording(false);
            clearInterval(callTimerRef.current);
        }
    };

    const uploadVoiceMessage = async (blob) => {
        const target = getTargetChatId();
        if (!target) return;
        
        const formData = new FormData();
        formData.append("chat_id", target);
        formData.append("voice_file", blob, "voice.ogg");
        
        fetch("/api/upload_voice", { method: "POST", body: formData })
            .then(r => r.json())
            .then(d => {
                if (d.status === "success") {
                    setMessages(p => [...p, { id: Date.now(), text: "🎤 Voice Message", time: new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}), sender: "mine" }]);
                }
            });
    };

    // ==========================================
    // UI HANDLERS
    // ==========================================
    const sendMessage = () => {
        if (!inputValue.trim()) return;
        const target = getTargetChatId();
        const text = inputValue;
        setMessages(p => [...p, { id: Date.now(), text, time: new Date().toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}), sender: "mine" }]);
        setInputValue("");
        fetch("/api/send", { method: "POST", headers: {"Content-Type":"application/json"}, body: JSON.stringify({ chat_id: target, text }) });
    };

    const activeDialog = dialogs.find(d => d.id === sidebarActive);
    const targetName = recipient || activeDialog?.name || "Select Chat";

    return (
        <div className="telegram-app">
            {/* CALL OVERLAY */}
            {callState.isActive && (
                <div className="tg-call-overlay">
                    <div className="tg-call-header">
                        <div className={`tg-call-avatar ${callTimer === 0 ? 'calling' : ''}`}>
                            {callState.targetName.charAt(0).toUpperCase()}
                        </div>
                        <div className="tg-call-target">{callState.targetName}</div>
                        <div className="tg-call-status">
                            {callState.isOnHold ? "On Hold" : (callTimer > 0 ? formatTimer(callTimer) : callState.status)}
                        </div>
                    </div>

                    <div className="tg-call-actions">
                        <div className="tg-call-grid">
                            <div className="tg-call-action-btn" onClick={toggleMute}>
                                <div className={`tg-call-icon-circle ${callState.isMuted ? 'active' : ''}`}>
                                    <i className={callState.isMuted ? "fas fa-microphone-slash" : "fas fa-microphone"}></i>
                                </div>
                                <span className="tg-call-label">Mute</span>
                            </div>
                            <div className="tg-call-action-btn" onClick={toggleHold}>
                                <div className={`tg-call-icon-circle ${callState.isOnHold ? 'active' : ''}`}>
                                    <i className="fas fa-pause"></i>
                                </div>
                                <span className="tg-call-label">Hold</span>
                            </div>
                            <div className="tg-call-action-btn" onClick={toggleSpeaker}>
                                <div className={`tg-call-icon-circle ${callState.isSpeaker ? 'active' : ''}`}>
                                    <i className="fas fa-volume-up"></i>
                                </div>
                                <span className="tg-call-label">Speaker</span>
                            </div>
                        </div>

                        <div className="tg-call-main-btns">
                            {callState.isIncoming && callTimer === 0 ? (
                                <button className="tg-call-btn accept" onClick={answerCall}><i className="fas fa-phone"></i></button>
                            ) : null}
                            <button className="tg-call-btn decline" onClick={declineCall}><i className="fas fa-phone-slash"></i></button>
                        </div>
                    </div>
                </div>
            )}

            {/* SIDEBAR */}
            <div className="tg-sidebar">
                <div className="tg-search-header">
                    <div className="tg-search-bar">
                        <i className="fas fa-search" style={{color:'#8c929a', marginRight:10}}></i>
                        <input 
                            placeholder="Search" 
                            value={searchTerm}
                            onChange={(e) => handleSearch(e.target.value)}
                        />
                        {searchTerm && <i className="fas fa-times" style={{cursor:'pointer', color:'#8c929a'}} onClick={() => handleSearch("")}></i>}
                    </div>
                </div>
                <div className="tg-chat-list">
                    {isSearching ? (
                        <div className="tg-search-results">
                            <div style={{padding: '10px 16px', fontSize: 13, color: 'var(--tg-primary)', fontWeight: 600}}>Global Search</div>
                            {searchResults.map(u => (
                                <div key={u.id} className="tg-chat-item" onClick={() => { setRecipient(u.id); setSidebarActive(""); setSearchTerm(""); setIsSearching(false); }}>
                                    <div className="tg-avatar">{u.name[0]}</div>
                                    <div className="tg-chat-content">
                                        <div className="tg-chat-name">{u.name}</div>
                                        <div className="tg-chat-preview">@{u.username}</div>
                                    </div>
                                </div>
                            ))}
                            {!searchResults.length && <div style={{padding:20, textAlign:'center', color:'var(--tg-text-secondary)'}}>No users found</div>}
                        </div>
                    ) : (
                        dialogs.map(d => (
                            <div key={d.id} className={`tg-chat-item ${sidebarActive === d.id ? 'active' : ''}`} onClick={() => { setSidebarActive(d.id); setRecipient(""); }}>
                                <div className="tg-avatar">{d.name[0]}</div>
                                <div className="tg-chat-content">
                                    <div className="tg-chat-title-row">
                                        <div className="tg-chat-name">{d.name}</div>
                                        <div className="tg-chat-time">{d.time}</div>
                                    </div>
                                    <div className="tg-chat-preview">{d.message}</div>
                                </div>
                            </div>
                        ))
                    )}
                </div>
            </div>

            {/* MAIN */}
            <div className="tg-main">
                <div className="tg-chat-bg"></div>
                <div className="tg-header">
                    <div className="tg-avatar" style={{width:40,height:40,fontSize:16}}>{targetName[0]}</div>
                    <div className="tg-header-info">
                        <div className="tg-header-name">{targetName}</div>
                        <div className="tg-header-status">{wsStatus}</div>
                    </div>
                    <div className="tg-header-actions">
                        <span onClick={startCall}><i className="fas fa-phone"></i></span>
                        <span><i className="fas fa-ellipsis-v"></i></span>
                    </div>
                </div>

                <div className="tg-message-list">
                    {messages.map((m, i) => {
                        const isVoice = m.voice_url;
                        const isCall = String(m.text).toLowerCase().includes("call");
                        return (
                            <div key={m.id || i} className={`tg-msg-wrapper ${m.sender}`}>
                                <div className="tg-msg-bubble">
                                    {isVoice ? (
                                        <div className="tg-voice-player">
                                            <audio controls src={m.voice_url} className="tg-audio-elem"></audio>
                                        </div>
                                    ) : isCall ? (
                                        <div className="tg-call-log">
                                            <span className="tg-call-icon">📞</span>
                                            <div>
                                                <div style={{fontWeight:600}}>{m.text}</div>
                                                <div style={{fontSize:11,opacity:0.6}}>Telegram Call</div>
                                            </div>
                                        </div>
                                    ) : <div>{m.text}</div>}
                                    <div className="tg-msg-meta">{m.time}</div>
                                </div>
                            </div>
                        )
                    })}
                    <div ref={messagesEndRef} />
                </div>

                <div className="tg-input-area">
                    <div className="tg-input-box">
                        <span className="tg-action-icon"><i className="far fa-smile"></i></span>
                        <textarea 
                            className="tg-textarea" 
                            placeholder="Message" 
                            value={inputValue}
                            onChange={(e) => setInputValue(e.target.value)}
                            onKeyDown={(e) => e.key === 'Enter' && !e.shiftKey && (e.preventDefault(), sendMessage())}
                            rows="1"
                        />
                        <span className="tg-action-icon"><i className="fas fa-paperclip"></i></span>
                    </div>
                    <button 
                        className={`tg-send-btn ${isRecording ? 'recording' : ''}`} 
                        onClick={inputValue ? sendMessage : undefined}
                        onMouseDown={!inputValue ? startVoiceRecording : undefined}
                        onMouseUp={!inputValue ? stopVoiceRecording : undefined}
                        onMouseLeave={!inputValue && isRecording ? stopVoiceRecording : undefined}
                    >
                        <i className={inputValue ? "fas fa-paper-plane" : "fas fa-microphone"}></i>
                    </button>
                </div>
            </div>
        </div>
    );
}

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(<App />);
