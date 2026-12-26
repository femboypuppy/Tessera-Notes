"""Observe the Linux AT-SPI bridge separately from Orca. Synthetic fixture/demo only."""
import datetime
import json
import sys
import pyatspi

def utc():
    return datetime.datetime.now(datetime.timezone.utc).isoformat()

def describe(obj):
    try:
        if not obj:
            return None
        return {
            "name": obj.name,
            "role": obj.getRoleName(),
            "focus": obj.getState().contains(pyatspi.STATE_FOCUSED),
            "selected": obj.getState().contains(pyatspi.STATE_SELECTED),
        }
    except Exception as exc:
        return {"error": str(exc)}

def watch(event):
    try:
        source = describe(event.source)
        app = describe(event.source.getApplication())
        if app and not any(x in (app.get("name") or "").lower() for x in ("chrom", "firefox")):
            return
        data = event.any_data
        event_data = describe(data) if hasattr(data, 'getRoleName') else str(data)[:160]
        print(json.dumps({"utc":utc(),"type":event.type,"source":source,"application":app,
                          "detail1":event.detail1,"detail2":event.detail2,"data":event_data}),flush=True)
    except Exception as exc:
        print(json.dumps({"utc":utc(),"error":str(exc)}),flush=True)

if len(sys.argv)>1 and sys.argv[1]=="watch":
    pyatspi.Registry.registerEventListener(watch,
        'object:state-changed:focused','object:active-descendant-changed',
        'object:selection-changed','object:property-change:accessible-name',
        'object:text-changed','window:activate')
    print(json.dumps({"utc":utc(),"status":"watching"}),flush=True)
    pyatspi.Registry.start()
else:
    desktop=pyatspi.Registry.getDesktop(0)
    apps=[]
    targets=[]
    for app in desktop:
        a=describe(app)
        apps.append(a)
        if not a or not any(x in (a.get("name") or "").lower() for x in ("chrom", "firefox")):
            continue
        queue=[(app,0)]
        seen=0
        while queue and seen<1800 and len(targets)<120:
            node,depth=queue.pop(0)
            seen+=1
            d=describe(node)
            if d and (d.get("focus") or d.get("selected") or any(word in (d.get("name") or "").lower() for word in
                      ("calibration", "control choice", "tessera", "demo workspace", "command palette", "gagarin", "apollo", "skip to content", "change icon"))):
                targets.append({"depth":depth, **d})
            if depth>=18:
                continue
            try:
                queue.extend((child,depth+1) for child in node)
            except Exception:
                pass
    print(json.dumps({"utc":utc(),"desktopApplications":apps,"targets":targets}))
