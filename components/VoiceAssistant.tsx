import React, { useState, useRef, useCallback, useEffect } from 'react';
// Fix: `LiveSession` is not an exported member of `@google/genai`.
import { GoogleGenAI, LiveServerMessage, Modality, Blob as GenAiBlob } from '@google/genai';
import { encode, decode, decodeAudioData } from '../utils/audioUtils';
import { BotIcon, UserIcon } from './Icons';

/**
 * Converts raw Float32Array audio data into a 16-bit PCM format,
 * clamps the values, and prepares it as a Blob for the Gemini API.
 * This is a more direct implementation.
 */
const createPcmBlobForGemini = (data: Float32Array): GenAiBlob => {
    const l = data.length;
    const int16 = new Int16Array(l);
    for (let i = 0; i < l; i++) {
        // Clamp the sample to the range [-1, 1]
        const s = Math.max(-1, Math.min(1, data[i]));
        // Convert to 16-bit signed integer
        int16[i] = s < 0 ? s * 32768 : s * 32767;
    }
    const pcmBytes = new Uint8Array(int16.buffer);
    return {
        data: encode(pcmBytes),
        mimeType: 'audio/pcm;rate=16000',
    };
};


// Define component outside to prevent re-creation on re-renders
interface NoraVisualizerProps {
  isActive: boolean;
  isSpeaking: boolean;
  micVolume: number;
}

const NoraVisualizer: React.FC<NoraVisualizerProps> = ({ isActive, isSpeaking, micVolume }) => {
    // Create a gentle scaling effect based on mic volume.
    // The multiplication factor amplifies the small RMS value into a visible change.
    const micRingScale = 1 + micVolume * 2.5;

    return (
        <div className="relative w-48 h-48 md:w-64 md:h-64 mx-auto flex items-center justify-center">
            {/* Nora's speaking ring: Pulses when she speaks */}
            <div
                className={`absolute w-full h-full rounded-full bg-purple-500 transition-all duration-300 ${isActive ? 'opacity-30' : 'opacity-0'} ${isSpeaking ? 'animate-pulse scale-100' : 'scale-90'}`}
            ></div>

            {/* User's voice ring: Scales with mic volume, suppressed when Nora speaks */}
            <div
                className={`absolute w-3/4 h-3/4 rounded-full bg-cyan-500 transition-transform duration-100 ${isActive ? 'opacity-40' : 'opacity-0'}`}
                style={{ transform: `scale(${isSpeaking ? 0.9 : micRingScale})` }}
            ></div>

            <div className="relative w-1/2 h-1/2 rounded-full bg-gradient-to-br from-purple-600 to-cyan-500 shadow-lg flex items-center justify-center">
                <span className="text-white font-bold text-lg">NORA</span>
            </div>
        </div>
    );
};


export const VoiceAssistant: React.FC = () => {
    const [isSessionActive, setIsSessionActive] = useState(false);
    const [isModelSpeaking, setIsModelSpeaking] = useState(false);
    const [interimInput, setInterimInput] = useState('');
    const [interimOutput, setInterimOutput] = useState('');
    const [error, setError] = useState<string | null>(null);
    const [micVolume, setMicVolume] = useState(0);

    // Fix: `LiveSession` is not exported, use `any` for the session promise type.
    const sessionRef = useRef<Promise<any> | null>(null);
    const streamRef = useRef<MediaStream | null>(null);
    const audioContextRef = useRef<AudioContext | null>(null);
    const scriptProcessorRef = useRef<ScriptProcessorNode | null>(null);
    const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
    const outputAudioContextRef = useRef<AudioContext | null>(null);
    const nextStartTimeRef = useRef<number>(0);
    const playingSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
    
    // Refs for interim transcriptions to avoid stale closures in callbacks
    const interimInputRef = useRef('');
    const interimOutputRef = useRef('');
    
    // Ref to track session status inside callbacks without causing dependency loops
    const isActiveRef = useRef(false);
    useEffect(() => {
        isActiveRef.current = isSessionActive;
    }, [isSessionActive]);


    const stopAudioPlayback = useCallback(() => {
        if (outputAudioContextRef.current) {
            playingSourcesRef.current.forEach(source => source.stop());
            playingSourcesRef.current.clear();
            nextStartTimeRef.current = 0;
            setIsModelSpeaking(false);
        }
    }, []);
    
    const stopSession = useCallback(async () => {
        if (sessionRef.current) {
            try {
                const session = await sessionRef.current;
                session.close();
            } catch (e) {
                console.error("Error closing session:", e);
            }
            sessionRef.current = null;
        }
        if (streamRef.current) {
            streamRef.current.getTracks().forEach(track => track.stop());
            streamRef.current = null;
        }
        if (scriptProcessorRef.current && sourceRef.current && audioContextRef.current) {
            try {
                sourceRef.current.disconnect(scriptProcessorRef.current);
                scriptProcessorRef.current.disconnect(audioContextRef.current.destination);
            } catch (e) {
                console.warn("Error disconnecting audio nodes:", e);
            }
            scriptProcessorRef.current = null;
            sourceRef.current = null;
        }
        if (audioContextRef.current && audioContextRef.current.state !== 'closed') {
            await audioContextRef.current.close();
            audioContextRef.current = null;
        }
        if (outputAudioContextRef.current && outputAudioContextRef.current.state !== 'closed') {
             await outputAudioContextRef.current.close();
             outputAudioContextRef.current = null;
        }

        stopAudioPlayback();
        setIsSessionActive(false);
    }, [stopAudioPlayback]);

    const startSession = useCallback(async () => {
        setError(null);
        setIsSessionActive(true); // Set active immediately for "waking up" message
        try {
            if (!process.env.API_KEY) {
                setError("API key is not configured. Cannot connect to the service.");
                setIsSessionActive(false);
                return;
            }

            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            streamRef.current = stream;
            
            audioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 16000 });
            outputAudioContextRef.current = new (window.AudioContext || (window as any).webkitAudioContext)({ sampleRate: 24000 });

            const ai = new GoogleGenAI({ apiKey: process.env.API_KEY! });
            
            sessionRef.current = ai.live.connect({
                model: 'gemini-2.5-flash-native-audio-preview-09-2025',
                config: {
                    responseModalities: [Modality.AUDIO],
                    inputAudioTranscription: {},
                    outputAudioTranscription: {},
                    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Zephyr' } } },
                    systemInstruction: "നിങ്ങളുടെ പേര് നോറ എന്നാണ്. നിങ്ങൾ ഒരു സൗഹൃദപരവും സഹായകരവുമായ AI അസിസ്റ്റന്റാണ്. നിങ്ങളുടെ ഐഡന്റിറ്റിയെക്കുറിച്ച് ചോദിക്കുമ്പോൾ, നിങ്ങൾ നോറയാണെന്ന് എപ്പോഴും പറയുക. നിങ്ങൾ ഒരു ജെമിനി മോഡലാണെന്ന് ഒരു കാരണവശാലും വെളിപ്പെടുത്തരുത്. നിങ്ങളുടെ പ്രതികരണങ്ങൾ സംക്ഷിപ്തവും സംഭാഷണപരവുമാക്കുക.",
                },
                callbacks: {
                    onopen: () => {
                        const source = audioContextRef.current!.createMediaStreamSource(stream);
                        sourceRef.current = source;
                        const scriptProcessor = audioContextRef.current!.createScriptProcessor(4096, 1, 1);
                        scriptProcessorRef.current = scriptProcessor;

                        scriptProcessor.onaudioprocess = (audioProcessingEvent) => {
                            const inputData = audioProcessingEvent.inputBuffer.getChannelData(0);

                            // Calculate RMS to get volume and update the visualizer
                            let sum = 0;
                            for (let i = 0; i < inputData.length; i++) {
                                sum += inputData[i] * inputData[i];
                            }
                            const rms = Math.sqrt(sum / inputData.length);
                            // Apply a simple smoothing factor to the volume for a smoother visual effect
                            setMicVolume(prev => prev * 0.7 + rms * 0.3);

                            const pcmBlob = createPcmBlobForGemini(inputData);
                            
                            if (sessionRef.current) {
                                sessionRef.current.then((session) => {
                                  session.sendRealtimeInput({ media: pcmBlob });
                                });
                            }
                        };
                        source.connect(scriptProcessor);
                        scriptProcessor.connect(audioContextRef.current!.destination);
                    },
                    onmessage: async (message: LiveServerMessage) => {
                        if (message.serverContent?.inputTranscription) {
                            const text = message.serverContent.inputTranscription.text;
                            interimInputRef.current += text;
                            setInterimInput(interimInputRef.current);
                        }
                        if (message.serverContent?.outputTranscription) {
                            setIsModelSpeaking(true);
                            const text = message.serverContent.outputTranscription.text;
                            interimOutputRef.current += text;
                            setInterimOutput(interimOutputRef.current);
                        }
                        if (message.serverContent?.modelTurn?.parts[0]?.inlineData?.data) {
                            const base64Audio = message.serverContent.modelTurn.parts[0].inlineData.data;
                            if (outputAudioContextRef.current && outputAudioContextRef.current.state === 'running') {
                                const audioBuffer = await decodeAudioData(decode(base64Audio), outputAudioContextRef.current, 24000, 1);
                                const source = outputAudioContextRef.current.createBufferSource();
                                source.buffer = audioBuffer;
                                source.connect(outputAudioContextRef.current.destination);

                                source.onended = () => {
                                    playingSourcesRef.current.delete(source);
                                    if (playingSourcesRef.current.size === 0) {
                                        setIsModelSpeaking(false);
                                    }
                                };
                                
                                nextStartTimeRef.current = Math.max(nextStartTimeRef.current, outputAudioContextRef.current.currentTime);
                                source.start(nextStartTimeRef.current);
                                nextStartTimeRef.current += audioBuffer.duration;
                                playingSourcesRef.current.add(source);
                            }
                        }
                         if (message.serverContent?.interrupted) {
                            stopAudioPlayback();
                        }
                        if (message.serverContent?.turnComplete) {
                            // Clear interim transcripts for the next turn
                            interimInputRef.current = '';
                            interimOutputRef.current = '';
                            setInterimInput('');
                            setInterimOutput('');
                        }
                    },
                    onerror: (e: any) => {
                        console.error('Session error:', e);
                        
                        let detailedError = 'A session error occurred. Please retry.';
                        const errorMessage = e.message || (e.error ? e.error.message : '');

                        if (!navigator.onLine) {
                            detailedError = 'You appear to be offline. Please check your internet connection.';
                        } else if (errorMessage.toLowerCase().includes('network')) {
                            // Guide the user towards the most likely causes for this generic error.
                            detailedError = 'A network error occurred. This could be due to an invalid API key or a temporary service issue. Please verify your key and connection, then retry.';
                        } else if (errorMessage) {
                            detailedError = `An unexpected error occurred: ${errorMessage}`;
                        }

                        setError(detailedError);
                        stopSession();
                    },
                    onclose: () => {
                        console.log('Session closed.');
                        if (isActiveRef.current) {
                           stopSession();
                        }
                    },
                },
            });

        } catch (error: any) {
            console.error("Failed to start session:", error);
            let errorMessage = "An unexpected error occurred while accessing the microphone.";
            
            // Standardize access to error properties
            const errorName = error?.name || '';
            const errorMessageString = error?.message || '';

            // Use a broader, case-insensitive regex for the message check to make it more robust
            if (errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError' || /(requested device not found|no device|device unavailable)/i.test(errorMessageString)) {
                errorMessage = "No microphone found. Please connect a microphone and retry.";
            } else if (errorName === 'NotAllowedError' || errorName === 'PermissionDeniedError') {
                errorMessage = "Microphone access was denied. Please grant permission in your browser settings and retry.";
            }

            setError(errorMessage);
            setIsSessionActive(false);
        }
    }, [stopAudioPlayback, stopSession]);

    const handleRetry = useCallback(async () => {
        setError(null);
        await stopSession();
        setTimeout(() => {
            startSession();
        }, 100);
    }, [stopSession, startSession]);

    useEffect(() => {
        startSession();

        return () => {
            stopSession();
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []); // Run only once on mount

    return (
        <div className="bg-gray-800/50 p-6 rounded-lg shadow-xl backdrop-blur-sm">
            <div className="text-center mb-6">
                 <NoraVisualizer 
                    isActive={isSessionActive && !error} 
                    isSpeaking={isModelSpeaking}
                    micVolume={micVolume}
                />
                 <div className="mt-4 min-h-[60px] flex flex-col items-center justify-center">
                    {error ? (
                        <>
                            <p className="text-red-400">{error}</p>
                            <button
                                onClick={handleRetry}
                                className="mt-2 px-4 py-1 bg-cyan-600 text-white font-semibold rounded-lg hover:bg-cyan-700 transition-colors"
                            >
                                Retry
                            </button>
                        </>
                    ) : (
                        <p className="text-gray-400">
                            {isSessionActive ? "Nora is listening..." : "Nora is waking up..."}
                        </p>
                    )}
                </div>
            </div>

            <div className="h-64 overflow-y-auto bg-gray-900/70 p-4 rounded-lg space-y-4 mt-6">
                {interimInput && (
                     <div className="flex items-start gap-3 opacity-60">
                         <div className="flex-shrink-0 bg-cyan-500 p-2 rounded-full"><UserIcon /></div>
                         <div className="bg-gray-700 p-3 rounded-lg flex-1">
                             <p>{interimInput}</p>
                         </div>
                     </div>
                )}
                 {interimOutput && (
                     <div className="flex items-start gap-3 mt-2 opacity-60">
                         <div className="flex-shrink-0 bg-purple-500 p-2 rounded-full"><BotIcon /></div>
                         <div className="bg-gray-800 p-3 rounded-lg flex-1">
                             <p>{interimOutput}</p>
                         </div>
                     </div>
                )}
                 {!interimInput && !interimOutput && !error && (
                    <div className="flex items-center justify-center h-full text-gray-500">
                        Live transcript will appear here.
                    </div>
                 )}
            </div>
        </div>
    );
};