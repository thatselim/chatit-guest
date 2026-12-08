// Firebase client config for the ChatIt web guest page.
// These are the project's public client values (same values the Android
// app already ships in google-services.json). They identify the project;
// access is still controlled by Firestore security rules + anonymous auth.
export const firebaseConfig = {
  "apiKey": "AIzaSyCalpbgTKdgQZ2iWoHBIVbXyQck0UqUQXc",
  "authDomain": "gen-lang-client-0548763036.firebaseapp.com",
  "projectId": "gen-lang-client-0548763036",
  "storageBucket": "gen-lang-client-0548763036.firebasestorage.app",
  "messagingSenderId": "12445614740",
  "appId": "1:12445614740:android:c02b39d8b4aa70b80d2a81"
};

// Named Firestore database used by the Android app (see
// app/src/main/res/values/firebase_applet_config.xml).
export const FIRESTORE_DATABASE_ID = "ai-studio-android-chatit-f03b1268-9e59-4876-9a95-3f802408f16e";
