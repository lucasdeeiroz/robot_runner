import React, { createContext, useContext, useState, useEffect } from 'react';
import { 
  User, 
  onAuthStateChanged, 
  signInWithCredential,
  signInWithPopup,
  signInWithRedirect,
  getRedirectResult,
  GoogleAuthProvider, 
  signOut as firebaseSignOut 
} from 'firebase/auth';
import { auth } from './firebase';
import { feedback } from './feedback';
import { invoke, isTauriRuntime, listen } from '@/lib/transport';
import { openUrl } from '@tauri-apps/plugin-opener';
import { setUserTargeting } from './remoteConfig';

interface AuthContextType {
  user: User | null;
  loading: boolean;
  loginLoading: boolean;
  skippedLogin: boolean;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
  skipLogin: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [loading, setLoading] = useState(true);
  const [loginLoading, setLoginLoading] = useState(false);
  const [skippedLogin, setSkippedLogin] = useState(() => localStorage.getItem('skippedLogin') === 'true');

  useEffect(() => {
    if (!auth) {
      console.warn("[Auth] Firebase Auth is not initialized. Skipping auth listener.");
      setLoading(false);
      return;
    }

    // Safety timeout: if Firebase Auth takes more than 10s to respond, stop loading
    const safetyTimer = setTimeout(() => {
      console.warn("[Auth] Firebase Auth took too long to initialize, bypassing loading...");
      setLoading(false);
    }, 10000);

    // Complete any pending Firebase redirect sign-in on Web / Mobile browsers
    if (!isTauriRuntime()) {
      void getRedirectResult(auth)
        .then((result) => {
          if (result?.user) {
            localStorage.removeItem('skippedLogin');
            setSkippedLogin(false);
            feedback.toast.success('auth.login_success');
          }
        })
        .catch((err: any) => {
          console.error('[Auth] Redirect login failed:', err);
          if (err?.code === 'auth/unauthorized-domain') {
            feedback.toast.error('auth.unauthorized_domain');
          } else {
            feedback.toast.error('auth.login_error');
          }
        });
    }

    const unsubscribe = onAuthStateChanged(auth, (user) => {
      clearTimeout(safetyTimer);
      setUser(user);
      if (user) {
        localStorage.removeItem('skippedLogin');
        setSkippedLogin(false);
      }
      
      const isSkipped = localStorage.getItem('skippedLogin') === 'true';
      if (!user && isSkipped) {
        setUserTargeting('noLogin');
      } else {
        setUserTargeting(user?.email || null);
      }
      
      setLoading(false);
    });

    return () => {
      clearTimeout(safetyTimer);
      unsubscribe();
    };
  }, []);

  const signInWithGoogle = async () => {
    if (!auth) {
      feedback.toast.error("auth.config_missing");
      return;
    }
    setLoginLoading(true);
    try {
      // Web Mode: use Firebase Web Auth directly (popup with automatic redirect fallback on mobile)
      if (!isTauriRuntime()) {
        const provider = new GoogleAuthProvider();
        provider.setCustomParameters({ prompt: 'select_account' });
        try {
          await signInWithPopup(auth, provider);
          localStorage.removeItem('skippedLogin');
          setSkippedLogin(false);
          feedback.toast.success('auth.login_success');
        } catch (popupErr: any) {
          const code = popupErr?.code || '';
          if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request' || code === 'auth/user-cancelled') {
            return;
          }
          if (code === 'auth/popup-blocked') {
            // A redirect would lose its result in browsers that block third-party storage
            feedback.toast.error('auth.popup_blocked');
            return;
          }
          if (code === 'auth/operation-not-supported-in-this-environment') {
            await signInWithRedirect(auth, provider);
            return;
          }
          if (code === 'auth/unauthorized-domain') {
            feedback.toast.error('auth.unauthorized_domain');
            return;
          }
          throw popupErr;
        }
        return;
      }

      console.log("Starting External Browser Auth Flow...");
      
      // 1. Set up listeners for the Rust loopback server events
      const authPromise = new Promise<string>((resolve, reject) => {
        let timeout = setTimeout(() => {
          cleanup();
          reject(new Error("Timeout"));
        }, 300000); // 5 min

        const unlistenReady = listen<{ port: number; state: string }>('auth-server-ready', (event) => {
          const { port, state } = event.payload;
          const projectID = import.meta.env.VITE_FIREBASE_PROJECT_ID;
          const apiKey = import.meta.env.VITE_FIREBASE_API_KEY;
          
          const bridgeUrl = `https://${projectID}.firebaseapp.com/login.html?port=${encodeURIComponent(String(port))}&state=${encodeURIComponent(state)}&apiKey=${encodeURIComponent(apiKey)}`;
          console.log(`Opening Firebase auth bridge on port ${port}`);
          openUrl(bridgeUrl);
        });

        const unlistenSuccess = listen<{ code: string }>('auth-code-received', (event) => {
          clearTimeout(timeout);
          cleanup();
          resolve(event.payload.code);
        });

        const unlistenError = listen<string>('auth-error', (event) => {
          clearTimeout(timeout);
          cleanup();
          reject(new Error(event.payload));
        });

        const cleanup = async () => {
          (await unlistenReady)();
          (await unlistenSuccess)();
          (await unlistenError)();
        };
      });

      // 3. Start the Rust server
      await invoke('start_auth_server');

      // 4. Wait for the token
      const idToken = await authPromise;

      // 5. Sign in to Firebase using the received ID Token
      const credential = GoogleAuthProvider.credential(idToken);
      await signInWithCredential(auth, credential);

      console.log("External Auth Successful");
      feedback.toast.success('auth.login_success');
    } catch (error: any) {
      console.error("External Auth Error:", error);
      feedback.toast.error('auth.login_error');
    } finally {
      setLoginLoading(false);
    }
  };

  const signOut = async () => {
    localStorage.removeItem('skippedLogin');
    setSkippedLogin(false);
    if (!auth) return;
    try {
      await firebaseSignOut(auth);
      feedback.toast.success('auth.logout_success');
    } catch (error: any) {
      feedback.toast.error('auth.logout_error');
    }
  };

  const skipLogin = () => {
    localStorage.setItem('skippedLogin', 'true');
    setSkippedLogin(true);
    setUserTargeting('noLogin');
  };

  return (
    <AuthContext.Provider value={{ user, loading, loginLoading, skippedLogin, signInWithGoogle, signOut, skipLogin }}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
