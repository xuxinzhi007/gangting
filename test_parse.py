import unittest

from parse import cpu_percent, cpu_sample, format_uptime, memory_bytes, parse_ini, parse_players, parse_systemctl_show, public_config, quote_arg


INI = """
# comment
PublicName=萌新生存服
Map=Muldraugh, KY
Mods=B42Trans_CN;B42ModTrans_CN
WorkshopItems=3556544454;3556540080
DefaultPort=16261
UDPPort=16262
MaxPlayers=16
Open=true
Public=true
Password=
RCONPassword=secret-value
"""


class ParseTests(unittest.TestCase):
    def test_public_config_hides_rcon_password(self):
        shown = public_config(parse_ini(INI))
        self.assertEqual(shown["publicName"], "萌新生存服")
        self.assertEqual(shown["mods"][0]["workshop"], "3556544454")
        self.assertNotIn("secret-value", str(shown))
        self.assertFalse(shown["hasPassword"])
        self.assertEqual(shown["rules"][-1]["label"], "进服密码")
        self.assertEqual(shown["rules"][-1]["value"], "没有")
        self.assertNotIn("玩家对战", [item["label"] for item in shown["rules"]])

    def test_server_rules_write_does_not_touch_rcon(self):
        from parse import apply_server_rules
        original = "PVP=true\nPassword=\nRCONPassword=secret-value\n"
        rewritten, changed = apply_server_rules(original, {"PVP": False, "Password": "door-123"})
        self.assertEqual(changed, ["PVP", "Password"])
        self.assertIn("PVP=false\n", rewritten)
        self.assertIn("Password=door-123\n", rewritten)
        self.assertIn("RCONPassword=secret-value", rewritten)
        with self.assertRaises(ValueError):
            apply_server_rules(original, {"RCONPassword": "nope"})
        renamed, renamed_changed = apply_server_rules("PublicName=My PZ Server\nPVP=true\n", {"PublicName": "岗亭生存"})
        self.assertEqual(renamed_changed, ["PublicName"])
        self.assertIn("PublicName=岗亭生存\n", renamed)

    def test_visits_and_chat_keep_the_clock_and_name(self):
        from parse import parse_chat, parse_visits, quiet_lines
        visits = parse_visits([
            '[11-10-26 15:22:44.121] event="receive-packet" message="client-connect" username="xiaoxin" connection-type="Steam".',
            '[11-10-26 15:24:16.802] event="fully-connected" message="" username="xiaoxin" connection-type="Steam".',
            '[11-10-26 15:38:21.161] event="RakNet" message="connection-lost" username="xiaoxin" connection-type="Disconnected".',
            '[11-10-26 15:38:21.181] event="disconnect" message="receive-disconnect" username="xiaoxin" connection-type="Disconnected".',
        ])
        self.assertEqual([(item["name"], item["action"]) for item in visits], [
            ("xiaoxin", "进来了"),
            ("xiaoxin", "离开了"),
        ])
        chat = parse_chat([
            "[17-10-26 17:43:44.958][info] Chat server successfully initialized.",
            "[17-10-26 18:10:15.901][info] Got message:ChatMessage{chat=General, author='test1', text='在这里'}.",
            "[17-10-26 18:10:15.902][info] Message ChatMessage{chat=General, author='test1', text='在这里'} sent to chat (id = 0) members.",
        ])
        self.assertEqual(chat, [{"time": "17-10-26 18:10:15.901", "text": "test1: 在这里"}])
        quiet = quiet_lines(["SERVER STARTED", "ItemPickInfo -> skip", "RCON listening"])
        self.assertEqual(quiet, ["SERVER STARTED", "RCON listening"])

    def test_online_player_without_a_save_is_listed_without_coordinates(self):
        from parse import mark_online
        marked = mark_online(
            [{"name": "xiaoxin", "x": 10600, "y": 9700, "z": 0}],
            ["xiaoxin", "林夏"],
        )
        self.assertTrue(marked[0]["online"])
        self.assertEqual(marked[0]["name"], "xiaoxin")
        self.assertIsNone(marked[1]["x"])
        self.assertEqual(marked[1]["name"], "林夏")

    def test_players_keep_the_character_after_the_dash(self):
        text = "Players connected (1):\n-阿宁\n"
        self.assertEqual(parse_players(text), ["阿宁"])
        self.assertEqual(parse_players("- 阿宁"), [" 阿宁"])

    def test_registered_accounts_skip_secrets(self):
        import sqlite3
        import tempfile
        from pathlib import Path

        from host import list_accounts

        root = Path(tempfile.mkdtemp())
        ini = root / "Zomboid" / "Server" / "servertest.ini"
        ini.parent.mkdir(parents=True)
        ini.write_text("PublicName=养老生存\n", encoding="utf-8")
        database = root / "Zomboid" / "db" / "servertest.db"
        database.parent.mkdir(parents=True)
        connection = sqlite3.connect(database)
        connection.executescript(
            """
            CREATE TABLE role (id INTEGER, name TEXT);
            CREATE TABLE whitelist (
              username TEXT, password TEXT, role INTEGER, lastConnection TEXT, steamid TEXT
            );
            INSERT INTO role VALUES (2, 'user'), (7, 'admin');
            INSERT INTO whitelist VALUES ('test1', 'secret-hash', 2, '2026-10-17 17:55:17', '7656119');
            INSERT INTO whitelist VALUES ('xiaoxin', 'other-hash', 7, NULL, NULL);
            """
        )
        connection.commit()
        connection.close()
        accounts = list_accounts({"iniPath": str(ini)})
        self.assertEqual([item["name"] for item in accounts], ["test1", "xiaoxin"])
        self.assertEqual(accounts[0]["roleLabel"], "普通玩家")
        self.assertEqual(accounts[0]["seen"], "2026-10-17 17:55:17")
        self.assertEqual(accounts[1]["role"], "admin")
        self.assertFalse(accounts[1]["online"])
        dumped = str(accounts)
        self.assertNotIn("secret-hash", dumped)
        self.assertNotIn("7656119", dumped)

    def test_systemctl_monotonic_clock_is_kept(self):
        text = "ActiveState=active\nSubState=running\nActiveEnterTimestampMonotonic=910000000\nMainPID=12\n"
        status = parse_systemctl_show(text)
        self.assertTrue(status["running"])
        self.assertEqual(status["monotonicUsec"], 910000000)

    def test_inactive_unit_has_no_start(self):
        status = parse_systemctl_show("ActiveState=inactive\nActiveEnterTimestampMonotonic=0\n")
        self.assertFalse(status["running"])
        self.assertEqual(status["monotonicUsec"], 0)

    def test_uptime_uses_the_boot_clock(self):
        from parse import uptime_from_monotonic
        self.assertEqual(int(uptime_from_monotonic(910_000_000, 1000)), 90)
        self.assertEqual(uptime_from_monotonic(0, 1000), 0)

    def test_uptime_matches_the_day_hour_minute_reading(self):
        self.assertEqual(format_uptime(1 * 86400 + 10 * 3600 + 16 * 60), "1 天 10 小时 16 分钟")
        self.assertEqual(format_uptime(30), "不到 1 分钟")

    def test_quote_rejects_broken_quotes(self):
        with self.assertRaises(ValueError):
            quote_arg('say "hi"', "消息")
        self.assertEqual(quote_arg("今晚重启", "消息"), "今晚重启")
        self.assertEqual(quote_arg("a" * 80, "密码", 80), "a" * 80)


class CommandTests(unittest.TestCase):
    def test_catalog_covers_the_console_and_hides_builders(self):
        from commands import build, catalog
        shown = catalog()
        self.assertGreater(len(shown), 40)
        self.assertIn("kickuser", [item["official"] for item in shown])
        self.assertNotIn("build", shown[0])

    def test_kick_and_password_commands_are_built_not_echoed(self):
        from commands import build
        kicked = build("kickuser", {"username": "xiaoxin", "reason": "挂机"})
        self.assertEqual(kicked["line"], 'kickuser "xiaoxin" -r "挂机"')
        self.assertFalse(kicked["secret"])
        access = build("setaccesslevel", {"username": "xiaoxin", "level": "moderator"})
        self.assertEqual(access["line"], 'setaccesslevel "xiaoxin" "moderator"')
        player = build("setaccesslevel", {"username": "xiaoxin", "level": "user"})
        self.assertEqual(player["line"], 'setaccesslevel "xiaoxin" "user"')
        with self.assertRaises(ValueError):
            build("setaccesslevel", {"username": "xiaoxin", "level": "none"})
        with self.assertRaises(ValueError):
            build("teleportspot", {"username": "xiaoxin", "coords": "10646,9654,0"})
        moved = build("teleportplayer", {"username": "xiaoxin", "target": "林夏"})
        self.assertEqual(moved["line"], 'teleportplayer "xiaoxin" "林夏"')
        speed = build("settimespeed", {"period": "10"})
        self.assertEqual(speed["line"], "setTimeSpeed 10")
        hidden = build("setpassword", {"username": "xiaoxin", "password": "new-pass"})
        self.assertTrue(hidden["secret"])
        self.assertIn("new-pass", hidden["line"])
        with self.assertRaises(ValueError):
            build("createhorde", {"count": "500", "username": "xiaoxin"})
        here = build("createhorde2", {"coords": "7895,11504,0", "count": "20", "radius": "6"})
        self.assertEqual(
            here["line"],
            "createhorde2 -x 7895 -y 11504 -z 0 -count 20 -radius 6 "
            "-crawler false -isFallOnFront false -isFakeDead false -knockedDown false -health 1 -outfit",
        )
        with self.assertRaises(ValueError):
            build("createhorde2", {"coords": "1;2;0", "count": "1", "radius": "1"})
        with self.assertRaises(ValueError):
            build("kickuser", {"username": 'a"b'})


class VehicleTests(unittest.TestCase):
    def test_vehicle_rows_stay_inside_the_window_and_skip_the_blob(self):
        import sqlite3
        import tempfile
        from pathlib import Path

        from host import vehicle_rows

        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "vehicles.db"
            connection = sqlite3.connect(database)
            connection.execute(
                "CREATE TABLE vehicles (id INTEGER PRIMARY KEY, wx INTEGER, wy INTEGER, x FLOAT, y FLOAT, data BLOB)"
            )
            connection.execute("INSERT INTO vehicles (wx, wy, x, y, data) VALUES (1, 1, 10620, 9730, ?)", (b"secret-blob",))
            connection.execute("INSERT INTO vehicles (wx, wy, x, y, data) VALUES (2, 2, 20000, 20000, ?)", (b"far",))
            connection.commit()
            connection.close()
            rows, capped = vehicle_rows(database, (10600, 10700, 9700, 9800))
        self.assertFalse(capped)
        self.assertEqual(rows, [{"id": 1, "x": 10620, "y": 9730}])
        self.assertNotIn("data", rows[0])


class SandboxTests(unittest.TestCase):
    def test_sandbox_keeps_untouched_lines_and_patches_one_value(self):
        from sandbox import apply_sandbox, parse_sandbox

        original = "\n".join([
            "SandboxVars = {",
            "    VERSION = 6,",
            "    -- 1 = Insane",
            "    -- 4 = Normal",
            "    Zombies = 4,",
            "    ZombieLore = {",
            "        Speed = 2,",
            "    },",
            "}",
            "",
        ])
        fields = {item["path"]: item for item in parse_sandbox(original)}
        self.assertEqual(fields["Zombies"]["options"][0]["label"], "Insane")
        self.assertEqual(fields["ZombieLore.Speed"]["value"], 2)
        rewritten, changed = apply_sandbox(original, {"Zombies": "1", "ZombieLore.Speed": "2"})
        self.assertEqual(changed, ["Zombies"])
        self.assertIn("    Zombies = 1,", rewritten)
        self.assertIn("        Speed = 2,", rewritten)
        self.assertIn("    -- 4 = Normal", rewritten)
        with self.assertRaises(ValueError):
            apply_sandbox(original, {"VERSION": "7"})


class UsageTests(unittest.TestCase):
    def test_cpu_and_memory(self):
        self.assertEqual(cpu_percent((100, 80), (200, 100)), 80.0)
        self.assertIsNone(cpu_percent((10, 10), (10, 10)))
        sample = cpu_sample("cpu  10 0 20 60 10 0 0 0\ncpu0 1 0 0 1 0 0 0 0\n")
        self.assertEqual(sample, (100, 70))
        used, total = memory_bytes("MemTotal: 8000000 kB\nMemAvailable: 2000000 kB\n")
        self.assertEqual(total, 8000000 * 1024)
        self.assertEqual(used, 6000000 * 1024)


class FileTests(unittest.TestCase):
    def test_backup_copies_the_save_directory(self):
        import tempfile
        from pathlib import Path
        import host

        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            ini = root / "Zomboid" / "Server" / "servertest.ini"
            ini.parent.mkdir(parents=True)
            ini.write_text("PublicName=x\n", encoding="utf-8")
            save = root / "Zomboid" / "Saves" / "Multiplayer" / "servertest"
            save.mkdir(parents=True)
            (save / "players.db").write_bytes(b"db")
            config = {"iniPath": str(ini), "logPath": str(root / "Zomboid" / "server-console.txt")}
            listed = host.server_files(config)
            self.assertTrue(any(row["label"] == "存档" and row["exists"] for row in listed["files"]))
            self.assertNotIn("RCONPassword", str(listed))
            name = host.backup_world(config)
            copied = root / "Zomboid" / "backups" / name / "players.db"
            self.assertEqual(copied.read_bytes(), b"db")
            self.assertIn(name, host.server_files(config)["backups"])


class WorkshopTests(unittest.TestCase):
    def test_workshop_link_and_ini_update(self):
        import tempfile
        from pathlib import Path
        from steam import _plain, add_mod_to_ini, collect_mod_ids, read_mod_ids, remove_mod_from_ini, workshop_id

        self.assertEqual(workshop_id("3556544454"), "3556544454")
        self.assertEqual(
            workshop_id("https://steamcommunity.com/sharedfiles/filedetails/?id=3556540080"),
            "3556540080",
        )
        self.assertEqual(read_mod_ids("name=X\nid=B42Trans_CN\n"), ["B42Trans_CN"])
        from steam import collect_mods
        dotted, dotted_changed = add_mod_to_ini("Mods=\nWorkshopItems=\n", "3717576490", "FantasyWorkshopVS42_4.0")
        self.assertTrue(dotted_changed)
        self.assertIn("Mods=FantasyWorkshopVS42_4.0\n", dotted)
        with self.assertRaises(ValueError):
            add_mod_to_ini("Mods=\nWorkshopItems=\n", "3717576490", "Bad;Id")
        self.assertEqual(_plain("[b]你好[/b]\n第二行"), "你好 第二行")
        import host
        self.assertEqual(host.workshop_job()["state"], "idle")
        self.assertEqual(host.cancel_workshop_download()["state"], "idle")
        import json
        import tempfile
        from panel import change_panel_password
        with tempfile.TemporaryDirectory() as raw:
            path = Path(raw) / "config.json"
            path.write_text(json.dumps({"password": "old-pass-1", "iniPath": "/tmp/a"}), encoding="utf-8")
            config = {"password": "old-pass-1"}
            change_panel_password(path, config, "old-pass-1", "new-pass-2")
            self.assertEqual(config["password"], "new-pass-2")
            self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["password"], "new-pass-2")
            self.assertNotIn("old-pass-1", path.read_text(encoding="utf-8"))
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            ini = root / "Server" / "servertest.ini"
            ini.parent.mkdir()
            ini.write_text("Mods=B42Trans_CN\nWorkshopItems=3556544454\n", encoding="utf-8")
            workshop = root / "pz" / "steamapps" / "workshop" / "content" / "108600"
            kept = workshop / "3556544454" / "mods" / "Example"
            kept.mkdir(parents=True)
            (kept / "mod.info").write_text("id=B42Trans_CN\n", encoding="utf-8")
            fresh = workshop / "3612345678" / "mods" / "NewMod" / "42"
            fresh.mkdir(parents=True)
            (fresh / "mod.info").write_text("id=NewMod\n", encoding="utf-8")
            bare = workshop / "3700000001"
            bare.mkdir()
            (bare / "preview.png").write_bytes(b"x")
            listed = {item["workshop"]: item for item in host.mod_choices({
                "iniPath": str(ini),
                "serverDir": str(root / "pz"),
            })}
            self.assertTrue(listed["3556544454"]["enabled"])
            self.assertEqual(listed["3612345678"]["id"], "NewMod")
            self.assertFalse(listed["3612345678"]["enabled"])
            self.assertEqual(listed["3700000001"]["id"], "")
            self.assertTrue(listed["3700000001"]["installed"])
        with tempfile.TemporaryDirectory() as raw:
            folder = Path(raw) / "3556544454" / "mods" / "Example"
            nested = folder / "42.21"
            nested.mkdir(parents=True)
            (folder / "mod.info").write_text("id=B42Trans_CN\n", encoding="utf-8")
            (nested / "mod.info").write_text("id=B42Trans_CN\n", encoding="utf-8")
            self.assertEqual(collect_mod_ids(Path(raw) / "3556544454"), ["B42Trans_CN"])
            loose = Path(raw) / "3612345678" / "NewMod" / "42.1"
            loose.mkdir(parents=True)
            (loose / "mod.info").write_text("id = NewMod\n", encoding="utf-8")
            self.assertEqual(collect_mod_ids(Path(raw) / "3612345678"), ["NewMod"])
            pack = Path(raw) / "3437629766" / "mods" / "CleanUI"
            (pack / "42.12").mkdir(parents=True)
            (pack / "42.19").mkdir()
            (pack / "42.12" / "mod.info").write_text("name=CleanUI [B42.12]\nid=CleanUI\n", encoding="utf-8")
            (pack / "42.19" / "mod.info").write_text(
                "name=CleanUI\nid=CleanUI\nrequire=\\NeatUI_Framework\n",
                encoding="utf-8",
            )
            body = Path(raw) / "3437629766" / "mods" / "VariableSkinNSFW_S" / "42"
            body.mkdir(parents=True)
            (body / "mod.info").write_text(
                "name=VSGirlBody_S_NSFW\nid=42_VSGirlBodyNSFW\nincompatible=\\42_VSGirlBodySFW,\\TombBody\n",
                encoding="utf-8",
            )
            records = {item["id"]: item for item in collect_mods(Path(raw) / "3437629766")}
            self.assertEqual(records["CleanUI"]["version"], "42.19")
            self.assertEqual(records["CleanUI"]["name"], "CleanUI")
            self.assertEqual(records["CleanUI"]["require"], ["NeatUI_Framework"])
            self.assertEqual(records["42_VSGirlBodyNSFW"]["incompatible"], ["42_VSGirlBodySFW", "TombBody"])
            (pack / "42.19" / "poster.png").write_bytes(b"\x89PNG\r\n")
            again = {item["id"]: item for item in collect_mods(Path(raw) / "3437629766")}
            self.assertEqual(again["CleanUI"]["poster"], "mods/CleanUI/42.19/poster.png")
        original = "Mods=B42Trans_CN\nWorkshopItems=3556544454\nRCONPassword=secret-value\n"
        rewritten, changed = add_mod_to_ini(original, "3556540080", "B42ModTrans_CN")
        self.assertTrue(changed)
        self.assertIn("Mods=B42Trans_CN;B42ModTrans_CN", rewritten)
        self.assertIn("WorkshopItems=3556544454;3556540080", rewritten)
        self.assertIn("RCONPassword=secret-value", rewritten)
        again, changed_again = add_mod_to_ini(rewritten, "3556540080", "B42ModTrans_CN")
        self.assertFalse(changed_again)
        self.assertEqual(again, rewritten)
        with self.assertRaises(ValueError):
            add_mod_to_ini(original, "3809901056", "ZCPB")
        removed, did_remove = remove_mod_from_ini(rewritten, "B42ModTrans_CN")
        self.assertTrue(did_remove)
        self.assertIn("Mods=B42Trans_CN\n", removed)
        self.assertIn("WorkshopItems=3556544454\n", removed)
        self.assertNotIn("3556540080", removed)
        self.assertIn("RCONPassword=secret-value", removed)


class WorkshopDownloadTests(unittest.TestCase):
    def test_finds_the_folder_steamcmd_actually_used(self):
        import tempfile
        from pathlib import Path

        from steam import path_from_steamcmd_log, workshop_item_dirs

        logged = path_from_steamcmd_log(
            'Success. Downloaded item 2286124931 to "/home/zomboid/Steam/steamapps/workshop/content/108600/2286124931"\n'
        )
        self.assertEqual(logged.as_posix(), "/home/zomboid/Steam/steamapps/workshop/content/108600/2286124931")
        self.assertIsNone(path_from_steamcmd_log("ERROR! Download item failed\n"))
        received, total = __import__("steam").download_progress(
            "Update state downloading, progress: 12.00 (31457280 / 625912531)\n"
        )
        self.assertEqual((received, total), (31457280, 625912531))
        self.assertEqual(__import__("steam").progress_bytes(100, 420000000), 420000000)
        from mihomo_tun import local_proxy_url
        sample = "mixed-port: 7890\nproxies:\n  - { server: secret.example, port: 443 }\nport: 7891\n"
        self.assertEqual(local_proxy_url(sample), "http://127.0.0.1:7890")
        self.assertEqual(local_proxy_url("socks-port: 7891\n"), "")
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            item = root / "Steam" / "steamapps" / "workshop" / "content" / "108600" / "2286124931"
            item.mkdir(parents=True)
            found = workshop_item_dirs("2286124931", [root / "steamcmd", root / "Steam"])
            self.assertEqual(found, [item])


class TunTests(unittest.TestCase):
    def test_only_the_tunnel_switch_changes(self):
        from mihomo_tun import set_tun_enable, tun_enable

        original = (
            "mixed-port: 7890\n"
            "tun:\n"
            "  enable: false\n"
            "  stack: system\n"
            "dns:\n"
            "  enable: true\n"
        )
        rewritten, changed = set_tun_enable(original, True)
        self.assertTrue(changed)
        self.assertIn("  enable: true\n", rewritten)
        self.assertIn("dns:\n  enable: true\n", rewritten)
        self.assertEqual(tun_enable(rewritten), (2, True))
        again, changed_again = set_tun_enable(rewritten, True)
        self.assertFalse(changed_again)
        self.assertEqual(again, rewritten)
        closed, did_close = set_tun_enable(rewritten, False)
        self.assertTrue(did_close)
        self.assertIn("  enable: false\n", closed)
        self.assertIn("dns:\n  enable: true\n", closed)
        with self.assertRaises(ValueError):
            set_tun_enable("mixed-port: 7890\n", True)


if __name__ == "__main__":
    unittest.main()
