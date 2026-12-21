package com.scriptorist.tabiya;

import android.os.Bundle;
import android.webkit.WebView;

import androidx.activity.OnBackPressedCallback;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Must happen before super.onCreate(): BridgeActivity builds the bridge there,
        // and a plugin registered afterwards would never be seen by the WebView.
        registerPlugin(FolderSyncPlugin.class);

        super.onCreate(savedInstanceState);

        // --- Back gesture / back button ---
        //
        // Capacitor 8 registers no back handling of its own, and with targetSdk 36 the
        // predictive back system ignores the legacy onBackPressed() override entirely,
        // so without this callback every gesture falls straight through to "leave the
        // app", whichever screen you are on.
        //
        // The web layer pushes a history entry per screen (see the router in main.js),
        // so the correct native behaviour is simply to walk that history back and only
        // leave the app once there is nothing left to pop.
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                if (webView != null && webView.canGoBack()) {
                    webView.goBack();
                } else {
                    // Nothing left in the web history: hand back to the system so the
                    // default behaviour (finish the activity) applies. Disabling this
                    // callback first prevents it from catching its own re-dispatch and
                    // looping forever.
                    setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                }
            }
        });
    }
}
