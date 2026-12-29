package com.niefeng712.windmovie;

import java.net.InetAddress;
import java.net.URL;

public class DlnaRendererTest {
    private interface Check { void run() throws Exception; }
    private static void rejected(Check check) throws Exception {
        try { check.run(); } catch (IllegalArgumentException expected) { return; }
        throw new AssertionError("unsafe endpoint accepted");
    }

    public static void main(String[] args) throws Exception {
        InetAddress ip = InetAddress.getByName("192.168.1.2");
        String response = "HTTP/1.1 200 OK\r\nLoCATIon: http://192.168.1.2:4500/a/d.xml\r\n";
        URL url = DlnaRenderer.location(response, ip);
        String xml = "<root xmlns='urn:schemas-upnp-org:device-1-0'><device><friendlyName>TV &amp; Room</friendlyName>"
            + "<deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType><serviceList>"
            + "<service><serviceType>urn:schemas-upnp-org:service:AVTransport:2</serviceType>"
            + "<controlURL>ctrl</controlURL></service></serviceList></device></root>";
        DlnaRenderer d = DlnaRenderer.describe(url, xml);
        assert d.name.equals("TV & Room") && d.control.toString().equals("http://192.168.1.2:4500/a/ctrl");
        String withBase = xml.replace("<device>", "<URLBase>http://192.168.1.2:8000/</URLBase><device>");
        assert DlnaRenderer.describe(url, withBase).control.toString().equals("http://192.168.1.2:8000/ctrl");
        assert DlnaRenderer.describe(url, xml.replace("AVTransport", "RenderingControl")) == null;
        assert DlnaRenderer.location(response, InetAddress.getByName("127.0.0.1")) == null;
        rejected(() -> DlnaRenderer.location(response, InetAddress.getByName("192.168.1.3")));
        rejected(() -> DlnaRenderer.describe(url, xml.replace("ctrl", "http://192.168.1.3/")));
        rejected(() -> DlnaRenderer.describe(url, "<!DOCTYPE root>" + xml));
        System.out.println("Android DLNA renderer parsing, URLBase and origin checks passed");
    }
}
