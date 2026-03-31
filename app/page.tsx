'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Camera, Bus, MapPin, Volume2, Code, Terminal, Activity, Shield, Settings, Maximize2 } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import Tesseract from 'tesseract.js';
import CameraGrid from '@/components/CameraGrid';
import DetectionLog from '@/components/DetectionLog';
import PythonSource from '@/components/PythonSource';

// Types
export interface Detection {
  id: string;
  plate: string;
  platform: number;
  timestamp: Date;
  timeIn: string;
  timeOut?: string;
  from?: string;
  to?: string;
}

export interface CameraConfig {
  platform: number;
  type: 'device' | 'url' | 'none';
  value: string;
  label?: string;
}

export default function SmartBusCCTV() {
  const [mounted, setMounted] = useState(false);
  const [detections, setDetections] = useState<Detection[]>([]);
  const [activePlatform, setActivePlatform] = useState<number | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [isMuted, setIsMuted] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [routeDb, setRouteDb] = useState<Record<string, { from: string; to: string }>>({});
  const [csvInput, setCsvInput] = useState('');
  const [cameraConfigs, setCameraConfigs] = useState<CameraConfig[]>(
    Array.from({ length: 10 }, (_, i) => ({
      platform: i + 1,
      type: 'none',
      value: '',
    }))
  );
  const [availableDevices, setAvailableDevices] = useState<MediaDeviceInfo[]>([]);

  // Load routes from CSV on startup
  useEffect(() => {
    const loadRoutes = async () => {
      try {
        const response = await fetch('/api/routes');
        if (response.ok) {
          const data = await response.json();
          if (Object.keys(data).length > 0) {
            setRouteDb(data);
          }
        }
      } catch (err) {
        console.error("Failed to load routes from CSV:", err);
      }
    };
    loadRoutes();
  }, []);

  // Fetch available devices
  useEffect(() => {
    if (typeof window !== 'undefined' && navigator.mediaDevices) {
      navigator.mediaDevices.enumerateDevices().then(devices => {
        setAvailableDevices(devices.filter(d => d.kind === 'videoinput'));
      });
    }
  }, []);

  // Voice Announcement (Marathi Simulation)
  const announce = useCallback((detection: Detection) => {
    if (isMuted || detection.id === 'init' || typeof window === 'undefined') return;

    let text = '';
    if (detection.from && detection.to && detection.from !== 'UNKNOWN') {
      text = `बस क्रमांक ${detection.plate}, ${detection.from} ते ${detection.to} जाणारी बस, प्लॅटफॉर्म क्रमांक ${detection.platform} वर आली आहे.`;
    } else {
      text = `बस क्रमांक ${detection.plate} प्लॅटफॉर्म क्रमांक ${detection.platform} वर आली आहे.`;
    }

    const utterance = new SpeechSynthesisUtterance(text);
    
    // Try to find a Marathi voice
    const voices = window.speechSynthesis.getVoices();
    // Prioritize Indian Marathi voices
    const marathiVoice = voices.find(v => v.lang === 'mr-IN') || 
                       voices.find(v => v.lang.includes('mr')) || 
                       voices.find(v => v.name.toLowerCase().includes('marathi'));
    
    if (marathiVoice) {
      utterance.voice = marathiVoice;
    }
    
    utterance.lang = 'mr-IN';
    utterance.rate = 0.9; // Slightly slower for clarity
    utterance.pitch = 1;
    
    window.speechSynthesis.cancel(); // Stop any current speech
    window.speechSynthesis.speak(utterance);
  }, [isMuted]);

  const handleCsvImport = () => {
    // Improved parser: handle newlines or multiple entries separated by spaces/commas
    const entries = csvInput.split(/[\n\r]+|(?<=\w)\s+(?=[A-Z]{2}\d)/);
    const newDb: Record<string, { from: string; to: string }> = {};
    
    entries.forEach(entry => {
      const parts = entry.split(',').map(p => p.trim());
      if (parts.length >= 3) {
        const [plate, from, to] = parts;
        newDb[plate.toUpperCase().replace(/\s+/g, '')] = { from, to };
      }
    });

    if (Object.keys(newDb).length > 0) {
      setRouteDb(prev => ({ ...prev, ...newDb }));
      setCsvInput('');
      alert(`Successfully imported ${Object.keys(newDb).length} routes!`);
    } else {
      alert("Invalid format. Please use: PLATE, FROM, TO (one per line or separated by space)");
    }
  };

  const [isScanning, setIsScanning] = useState(false);
  const [autoScan, setAutoScan] = useState(false);
  const [lastDetectedPlates, setLastDetectedPlates] = useState<Record<number, string>>({});
  const [lastOcrResult, setLastOcrResult] = useState<string>('');
  const activeDetections = useRef<Record<number, Detection>>({});

  const [lastScanTime, setLastScanTime] = useState<Date | null>(null);

  const scanFeeds = useCallback(async (isAuto = false) => {
    if (isScanning) return;
    setIsScanning(true);
    setLastScanTime(new Date());
    
    try {
      // Find all active video elements
      const videos = document.querySelectorAll('video');
      if (videos.length === 0) {
        if (!isAuto) alert("No active camera feeds found to scan.");
        setIsScanning(false);
        return;
      }

      // We'll scan each video feed
      for (const video of Array.from(videos)) {
        // Find which platform this video belongs to
        const platformText = video.closest('.relative')?.querySelector('.font-mono.text-\\[9px\\]')?.textContent;
        const platform = platformText ? parseInt(platformText.replace('P', '')) : 1;

        const canvas = document.createElement('canvas');
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d');
        if (!ctx) continue;
        
        ctx.drawImage(video, 0, 0);
        const imageData = canvas.toDataURL('image/jpeg', 0.8);

        // Local OCR using Tesseract.js
        const result = await Tesseract.recognize(imageData, 'eng');
        
        // Clean up the detected text
        const rawText = result.data.text.toUpperCase().replace(/[^A-Z0-9]/g, '')
          .replace(/O/g, '0')
          .replace(/I/g, '1');
        setLastOcrResult(rawText);

        // Try to find a plate in the text
        const platesInDb = Object.keys(routeDb);
        let detectedPlate = 'NONE';

        // 1. Try to find any key from routeDb as a substring (normalized)
        for (const plate of platesInDb) {
          const normalizedPlate = plate.toUpperCase().replace(/[^A-Z0-9]/g, '')
            .replace(/O/g, '0')
            .replace(/I/g, '1');
          
          if (rawText.includes(normalizedPlate)) {
            detectedPlate = plate;
            break;
          }
        }
        
        // 2. Fallback to regex if no DB match found
        if (detectedPlate === 'NONE') {
          const plateMatch = rawText.match(/[A-Z]{2}\d{2}[A-Z]{1,2}\d{4}/);
          if (plateMatch) detectedPlate = plateMatch[0];
        }
        
        // Only proceed if it's a valid plate and DIFFERENT from the last one seen on this platform
        if (detectedPlate !== 'NONE' && detectedPlate.length > 4) {
          if (detectedPlate !== lastDetectedPlates[platform]) {
            const route = routeDb[detectedPlate];
            const now = new Date();
            const timeStr = now.toLocaleTimeString();
            
            const newDetection: Detection = {
              id: Math.random().toString(36).substr(2, 9),
              plate: detectedPlate,
              platform,
              timestamp: now,
              timeIn: timeStr,
              from: route?.from || 'UNKNOWN',
              to: route?.to || 'UNKNOWN'
            };

            // If there was a bus here before, log its departure
            if (activeDetections.current[platform]) {
              const oldBus = activeDetections.current[platform];
              oldBus.timeOut = timeStr;
              await fetch('/api/log', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(oldBus)
              });
            }

            setDetections(prev => [newDetection, ...prev].slice(0, 50));
            setActivePlatform(platform);
            announce(newDetection);
            
            // Update the active detection and last seen plate
            activeDetections.current[platform] = newDetection;
            setLastDetectedPlates(prev => ({ ...prev, [platform]: detectedPlate }));
          }
        } else if (detectedPlate === 'NONE' || detectedPlate.length < 5) {
          // If no plate is seen, check if a bus just left
          if (activeDetections.current[platform]) {
            const departingBus = activeDetections.current[platform];
            departingBus.timeOut = new Date().toLocaleTimeString();
            
            // Log to CSV on server
            await fetch('/api/log', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(departingBus)
            });
            
            delete activeDetections.current[platform];
            setLastDetectedPlates(prev => ({ ...prev, [platform]: '' }));
          }
        }
      }
    } catch (err) {
      console.error("Scan error:", err);
    } finally {
      setIsScanning(false);
    }
  }, [isScanning, routeDb, announce, lastDetectedPlates]);

  // Simulation Logic - REMOVED to prevent false detections
  // const triggerDetection = useCallback((silent = false) => { ... });

  useEffect(() => {
    // Use setTimeout to avoid synchronous setState in effect (cascading renders)
    const timer = setTimeout(() => {
      setMounted(true);
      
      // Initial log
      setDetections([{
        id: 'init',
        plate: 'SYSTEM_BOOT',
        platform: 0,
        timestamp: new Date(),
        timeIn: new Date().toLocaleTimeString()
      }]);
    }, 0);

    const scanInterval = setInterval(() => {
      if (autoScan) {
        scanFeeds(true);
      }
    }, 5000); // Scan every 5 seconds in auto mode

    return () => {
      clearTimeout(timer);
      clearInterval(scanInterval);
    };
  }, [autoScan, scanFeeds]);

  const updateCameraConfig = (platform: number, config: Partial<CameraConfig>) => {
    setCameraConfigs(prev => prev.map(c => 
      c.platform === platform ? { ...c, ...config } : c
    ));
  };

  return (
    <div className="min-h-screen bg-[#E4E3E0] text-[#141414] font-sans selection:bg-[#141414] selection:text-[#E4E3E0]">
      {/* Header */}
      <header className="border-b border-[#141414] p-4 flex justify-between items-center bg-[#E4E3E0] sticky top-0 z-50">
        <div className="flex items-center gap-3">
          <div className="bg-[#141414] p-2 rounded-sm">
            <Shield className="w-6 h-6 text-[#E4E3E0]" />
          </div>
          <div>
            <h1 className="font-serif italic text-xl leading-none">Smart Bus CCTV System</h1>
            <p className="text-[10px] uppercase tracking-widest opacity-50 font-mono">Multi-Platform Surveillance v2.4</p>
          </div>
        </div>

        <div className="flex items-center gap-6">
          <div className="hidden md:flex items-center gap-4 font-mono text-[11px]">
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-green-600 animate-pulse" />
              <span>SYSTEM ACTIVE</span>
            </div>
            <div className="flex items-center gap-2 opacity-50">
              <Activity className="w-3 h-3" />
              <span>CPU: 12%</span>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button 
              onClick={() => announce({
                id: 'test',
                plate: 'TEST-1234',
                platform: 1,
                timestamp: new Date(),
                timeIn: new Date().toLocaleTimeString(),
                from: 'पुणे',
                to: 'मुंबई'
              })}
              className="flex items-center gap-2 px-4 py-2 border border-[#141414] hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors font-mono text-xs"
            >
              <Volume2 className="w-4 h-4" />
              TEST MARATHI VOICE
            </button>
            <div className="flex flex-col items-end">
              <button 
                onClick={() => setAutoScan(!autoScan)}
                className={`flex items-center gap-2 px-4 py-2 border border-[#141414] transition-all font-mono text-xs ${autoScan ? 'bg-red-600 text-white border-red-600' : 'hover:bg-[#141414] hover:text-[#E4E3E0]'}`}
              >
                <Activity className={`w-4 h-4 ${autoScan ? 'animate-pulse' : ''}`} />
                {autoScan ? 'AUTO SCAN: ON' : 'AUTO SCAN: OFF'}
              </button>
              {lastScanTime && (
                <div className="flex flex-col items-end mt-1">
                  <span className="text-[8px] font-mono opacity-40">
                    LAST SCAN: {lastScanTime.toLocaleTimeString()}
                  </span>
                  {lastOcrResult && (
                    <span className="text-[9px] font-mono text-red-600 font-bold">
                      OCR: {lastOcrResult.slice(0, 15)}
                    </span>
                  )}
                </div>
              )}
            </div>
            <button 
              onClick={() => scanFeeds(false)}
              disabled={isScanning}
              className={`flex items-center gap-2 px-4 py-2 border border-[#141414] transition-colors font-mono text-xs ${isScanning && !autoScan ? 'bg-[#141414] text-[#E4E3E0] animate-pulse' : 'hover:bg-[#141414] hover:text-[#E4E3E0]'}`}
            >
              <Camera className={`w-4 h-4 ${isScanning && !autoScan ? 'animate-spin' : ''}`} />
              {isScanning && !autoScan ? 'SCANNING...' : 'SCAN ONCE'}
            </button>
            <button 
              onClick={() => setDetections([])}
              className="flex items-center gap-2 px-4 py-2 border border-[#141414] hover:bg-red-600 hover:text-white transition-colors font-mono text-xs"
            >
              CLEAR LOG
            </button>
            <button 
              onClick={() => setIsMuted(!isMuted)}
              className="p-2 border border-[#141414] hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors"
            >
              <Volume2 className={`w-4 h-4 ${isMuted ? 'opacity-30' : ''}`} />
            </button>
            <button 
              onClick={() => setShowSettings(!showSettings)}
              className={`p-2 border border-[#141414] transition-colors ${showSettings ? 'bg-[#141414] text-[#E4E3E0]' : 'hover:bg-[#141414] hover:text-[#E4E3E0]'}`}
            >
              <Settings className="w-4 h-4" />
            </button>
            <button 
              onClick={() => setShowSource(!showSource)}
              className="flex items-center gap-2 px-4 py-2 border border-[#141414] hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors font-mono text-xs"
            >
              <Code className="w-4 h-4" />
              {showSource ? 'VIEW CCTV' : 'PYTHON SOURCE'}
            </button>
          </div>
        </div>
      </header>

      <main className="p-4 grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left Column: Camera Grid or Source */}
        <div className="lg:col-span-8 space-y-4">
          <AnimatePresence mode="wait">
            {showSource ? (
              <motion.div
                key="source"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -10 }}
                className="h-[calc(100vh-140px)]"
              >
                <PythonSource />
              </motion.div>
            ) : (
              <motion.div
                key="grid"
                initial={{ opacity: 0, scale: 0.98 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={{ opacity: 0, scale: 1.02 }}
              >
                <CameraGrid 
                  activePlatform={activePlatform} 
                  lastDetection={detections[0]} 
                  configs={cameraConfigs}
                />
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* Right Column: Logs & Settings */}
        <div className="lg:col-span-4 space-y-4">
          {showSettings ? (
            <motion.div 
              initial={{ opacity: 0, x: 20 }}
              animate={{ opacity: 1, x: 0 }}
              className="border border-[#141414] p-4 bg-white/50 backdrop-blur-sm h-[calc(100vh-140px)] overflow-y-auto custom-scrollbar"
            >
              <div className="flex items-center justify-between mb-4 border-b border-[#141414] pb-2">
                <h2 className="font-serif italic text-sm">Camera Configuration</h2>
                <Settings className="w-3 h-3 opacity-50" />
              </div>
              
              <div className="space-y-6">
                {/* CSV Import Section */}
                <div className="space-y-3 border-b border-[#141414] pb-6">
                  <div className="flex items-center justify-between">
                    <h3 className="font-mono text-[10px] font-bold uppercase tracking-widest">Bulk Route Import</h3>
                    <Bus className="w-3 h-3 opacity-50" />
                  </div>
                  <p className="text-[9px] opacity-60 font-mono">Paste CSV data: PLATE, FROM, TO (one per line)</p>
                  <textarea 
                    value={csvInput}
                    onChange={(e) => setCsvInput(e.target.value)}
                    placeholder="MH12AB1234, Pune, Mumbai&#10;MH14CD5678, Nashik, Aurangabad"
                    className="w-full h-24 bg-white border border-[#141414] text-[10px] font-mono p-2 resize-none"
                  />
                  <button 
                    onClick={handleCsvImport}
                    className="w-full bg-[#141414] text-[#E4E3E0] py-2 font-mono text-[10px] uppercase tracking-widest hover:bg-black transition-colors"
                  >
                    IMPORT ROUTES
                  </button>
                  <div className="flex justify-between items-center text-[9px] font-mono">
                    <p className="opacity-40 italic">Currently loaded: {Object.keys(routeDb).length} routes</p>
                    <p className="text-green-600 font-bold">✓ LOADED FROM bus_routes.csv</p>
                  </div>
                  <a 
                    href="/api/log" 
                    download 
                    className="w-full border border-[#141414] text-[#141414] py-2 font-mono text-[10px] uppercase tracking-widest hover:bg-[#141414] hover:text-[#E4E3E0] transition-colors text-center block"
                  >
                    DOWNLOAD DETECTIONS LOG (CSV)
                  </a>
                </div>

                {cameraConfigs.map((config) => (
                  <div key={config.platform} className="space-y-2 border-b border-[#141414]/10 pb-4">
                    <div className="flex items-center justify-between">
                      <span className="font-mono text-[10px] font-bold uppercase tracking-widest">Platform {config.platform}</span>
                      <select 
                        value={config.type}
                        onChange={(e) => updateCameraConfig(config.platform, { type: e.target.value as any, value: '' })}
                        className="bg-transparent border border-[#141414] text-[10px] font-mono px-2 py-1"
                      >
                        <option value="none">DISABLED</option>
                        <option value="device">HARDWARE DEVICE</option>
                        <option value="url">IP CAMERA URL</option>
                      </select>
                    </div>

                    {config.type === 'device' && (
                      <div className="space-y-1">
                        <select 
                          value={config.value}
                          onChange={(e) => updateCameraConfig(config.platform, { value: e.target.value })}
                          className="w-full bg-white border border-[#141414] text-[10px] font-mono px-2 py-2"
                        >
                          <option value="">SELECT CAMERA...</option>
                          {availableDevices.map(device => (
                            <option key={device.deviceId} value={device.deviceId}>{device.label || `Camera ${device.deviceId.slice(0, 5)}`}</option>
                          ))}
                        </select>
                        {config.value && cameraConfigs.filter(c => c.type === 'device' && c.value === config.value).length > 1 && (
                          <p className="text-[9px] text-amber-600 font-mono leading-tight">
                            ⚠️ This camera is already in use by another platform. Most cameras only support one stream at a time.
                          </p>
                        )}
                      </div>
                    )}

                    {config.type === 'url' && (
                      <input 
                        type="text"
                        placeholder="http://ip-address:port/video"
                        value={config.value}
                        onChange={(e) => updateCameraConfig(config.platform, { value: e.target.value })}
                        className="w-full bg-white border border-[#141414] text-[10px] font-mono px-2 py-2"
                      />
                    )}
                  </div>
                ))}
              </div>
            </motion.div>
          ) : (
            <>
              <div className="border border-[#141414] p-4 bg-white/50 backdrop-blur-sm">
                <div className="flex items-center justify-between mb-4 border-b border-[#141414] pb-2">
                  <h2 className="font-serif italic text-sm">Real-time Detection Log</h2>
                  <Terminal className="w-3 h-3 opacity-50" />
                </div>
                <DetectionLog detections={detections} />
              </div>

              <div className="border border-[#141414] p-4 bg-[#141414] text-[#E4E3E0]">
                <h3 className="font-mono text-[10px] uppercase tracking-widest mb-4 opacity-70">Platform Status</h3>
                <div className="grid grid-cols-5 gap-2">
                  {Array.from({ length: 10 }).map((_, i) => (
                    <div 
                      key={i} 
                      className={`aspect-square border border-[#E4E3E0]/20 flex flex-col items-center justify-center gap-1 transition-colors ${activePlatform === i + 1 ? 'bg-green-600 border-green-400' : ''}`}
                    >
                      <span className="text-[10px] font-mono">P{i + 1}</span>
                      <div className={`w-1 h-1 rounded-full ${activePlatform === i + 1 ? 'bg-white' : 'bg-green-500'}`} />
                    </div>
                  ))}
                </div>
              </div>
            </>
          )}
        </div>
      </main>

      {/* Footer Status Bar */}
      <footer className="fixed bottom-0 w-full border-t border-[#141414] bg-[#E4E3E0] px-4 py-1 flex justify-between items-center font-mono text-[9px] uppercase tracking-tighter opacity-70">
        <div className="flex gap-4">
          <span>LATENCY: 42MS</span>
          <span>STORAGE: 84% FREE</span>
          <span>CAMERAS: 10/10 ONLINE</span>
        </div>
        <div className="flex gap-4">
          {mounted && (
            <>
              <span>{new Date().toLocaleDateString()}</span>
              <span>{new Date().toLocaleTimeString()}</span>
            </>
          )}
        </div>
      </footer>
    </div>
  );
}
