package com.niefeng712.windmovie;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(WindExportPlugin.class);
        registerPlugin(WindUpdatePlugin.class);
        registerPlugin(WindTransportPlugin.class);
        registerPlugin(WindDlnaPlugin.class);
        super.onCreate(savedInstanceState);
    }
}
