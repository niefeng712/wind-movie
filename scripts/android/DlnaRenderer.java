package com.niefeng712.windmovie;

import java.io.StringReader;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URI;
import java.net.URL;
import java.util.Locale;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;
import org.w3c.dom.NodeList;
import org.xml.sax.InputSource;

final class DlnaRenderer {
    final String name, service;
    final URL control;

    private DlnaRenderer(String name, String service, URL control) {
        this.name = name;
        this.service = service;
        this.control = control;
    }

    // A multicast response may only refer to its sender. Never resolve a supplied host name.
    private static URI local(URI uri, String peer) {
        if (!"http".equalsIgnoreCase(uri.getScheme()) || !peer.equals(uri.getHost())
            || uri.getUserInfo() != null || uri.getFragment() != null || uri.getPort() > 65535
            || uri.getPort() == 0) throw new IllegalArgumentException();
        return uri;
    }

    static URL location(String packet, InetAddress sender) throws Exception {
        if (!(sender instanceof Inet4Address) || !sender.isSiteLocalAddress()
            || !packet.startsWith("HTTP/1.") || !packet.split("\n", 2)[0].contains(" 200")) return null;
        for (String line : packet.split("\r?\n")) {
            int colon = line.indexOf(':');
            if (colon > 0 && line.substring(0, colon).trim().equalsIgnoreCase("location")) {
                URI uri = new URI(line.substring(colon + 1).trim());
                return local(uri, sender.getHostAddress()).toURL();
            }
        }
        return null;
    }

    private static String text(Node parent, String tag) {
        for (Node n = parent.getFirstChild(); n != null; n = n.getNextSibling()) {
            if (tag.equals(n.getLocalName())) return n.getTextContent().trim();
        }
        return "";
    }

    static DlnaRenderer describe(URL location, String xml) throws Exception {
        String upper = xml.toUpperCase(Locale.ROOT);
        if (upper.contains("<!DOCTYPE") || upper.contains("<!ENTITY")) throw new IllegalArgumentException();
        DocumentBuilderFactory factory = DocumentBuilderFactory.newInstance();
        factory.setNamespaceAware(true);
        factory.setExpandEntityReferences(false);
        Document doc = factory.newDocumentBuilder().parse(new InputSource(new StringReader(xml)));
        String peer = location.getHost();
        String base = text(doc.getDocumentElement(), "URLBase");
        URI root = base.isEmpty() ? location.toURI() : local(new URI(base), peer);
        NodeList devices = doc.getElementsByTagNameNS("*", "device");
        for (int i = 0; i < devices.getLength(); i++) {
            Element device = (Element) devices.item(i);
            if (!text(device, "deviceType").matches("urn:schemas-upnp-org:device:MediaRenderer:[0-9]+")) continue;
            NodeList entries = device.getElementsByTagNameNS("*", "service");
            for (int j = 0; j < entries.getLength(); j++) {
                Node s = entries.item(j);
                String type = text(s, "serviceType");
                String path = text(s, "controlURL");
                if (!type.matches("urn:schemas-upnp-org:service:AVTransport:[0-9]+") || path.isEmpty()) continue;
                String name = text(device, "friendlyName");
                return new DlnaRenderer(name.isEmpty() ? peer : name.substring(0, Math.min(96, name.length())),
                    type, local(root.resolve(path), peer).toURL());
            }
        }
        return null;
    }
}
