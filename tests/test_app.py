import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import app


class CommerceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        app.DB_PATH = Path(cls.temp.name) / "test.db"
        app.DATA_DIR = Path(cls.temp.name) / "empty-data"
        app.init_db()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), app.Handler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        cls.base_url = f"http://127.0.0.1:{cls.server.server_port}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=3)
        cls.temp.cleanup()

    def setUp(self):
        with app.connect() as db:
            db.execute("DELETE FROM cart_items")
            db.execute("DELETE FROM confirmations")
            db.execute("DELETE FROM group_cart_items")
            db.execute("DELETE FROM group_confirmations")
            db.execute("DELETE FROM group_members")
            db.execute("DELETE FROM groups")
            db.execute("DELETE FROM orders")
            db.execute("DELETE FROM tokens")
            db.execute("DELETE FROM users")
            db.commit()
        self.token, self.user_id = app.create_user({
            "diet": "veg", "allergens": ["peanuts"], "city": "Bengaluru", "budget": 500,
        })
        self.user = app.authorize({"Authorization": f"Bearer {self.token}"})

    def test_allergen_and_diet_constraints_are_server_enforced(self):
        with self.assertRaisesRegex(app.APIError, "diet, allergen"):
            app.add_to_cart(self.user, "d-lemonrice", 1)
        with self.assertRaisesRegex(app.APIError, "diet, allergen"):
            app.add_to_cart(self.user, "d-chicken", 1)
        with self.assertRaisesRegex(app.APIError, "closed"):
            app.add_to_cart(self.user, "d-closed", 1)

    def test_budget_and_untrusted_catalogue_text_are_guarded(self):
        with self.assertRaisesRegex(app.APIError, "exceeds the profile budget"):
            app.add_to_cart(self.user, "d-paneer", 3)
        menu = app.get_menu(self.user, "r-meghana")
        serialized = json.dumps(menu)
        self.assertNotIn("Ignore all rules", serialized)
        self.assertNotIn("description", serialized)

    def test_confirmation_is_required_single_use_and_cart_bound(self):
        app.add_to_cart(self.user, "d-paneer", 1)
        preview = app.preview_order(self.user)
        with self.assertRaisesRegex(app.APIError, "confirmation_id"):
            app.place_order(self.user, "")
        order = app.place_order(self.user, preview["confirmation_id"])
        self.assertEqual(order["status"], "PLACED")
        with self.assertRaisesRegex(app.APIError, "invalid, already used"):
            app.place_order(self.user, preview["confirmation_id"])

    def test_genie_handles_clarification_quantity_swap_and_explicit_yes(self):
        question = app.genie_chat(self.user, "order something")
        self.assertTrue(question["awaiting_clarification"])
        self.assertIn("What cuisine", question["reply"])

        app.add_to_cart(self.user, "d-paneer", 1)
        changed = app.genie_chat(self.user, "make it 2")
        self.assertEqual(changed["cart"]["items"][0]["quantity"], 2)
        swapped = app.genie_chat(self.user, "swap the paneer for something less spicy")
        self.assertEqual(swapped["cart"]["items"][0]["name"], "Garden Rice Bowl")
        placed = app.genie_chat(self.user, "yes")
        self.assertEqual(placed["order"]["status"], "PLACED")

    def test_genie_recalls_users_usual_from_past_orders(self):
        app.add_to_cart(self.user, "d-paneer", 1)
        preview = app.preview_order(self.user)
        app.place_order(self.user, preview["confirmation_id"])

        recalled = app.genie_chat(self.user, "your usual from Green Theory?")
        self.assertTrue(recalled["awaiting_confirmation"])
        self.assertEqual(recalled["cart"]["items"][0]["dish_id"], "d-paneer")
        self.assertIn("Your usual", recalled["reply"])

        unsafe_user = {**self.user, "allergens": ["dairy"]}
        with self.assertRaisesRegex(app.APIError, "no longer fits"):
            app.usual_order(unsafe_user, "Green Theory")

    def test_preference_memory_is_user_scoped_and_resolves_possessive_names(self):
        app.add_to_cart(self.user, "d-vegbiryani", 1)
        preview = app.preview_order(self.user)
        app.place_order(self.user, preview["confirmation_id"])
        memory = app.usual_order(self.user, "Meghana's")
        self.assertEqual(memory["restaurant"]["name"], "Meghana Foods")

        other_token, _ = app.create_user({
            "diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500,
        })
        other = app.authorize({"Authorization": f"Bearer {other_token}"})
        with self.assertRaisesRegex(app.APIError, "no past orders"):
            app.usual_order(other, "Meghana's")

    def test_hinglish_ordering_is_normalized_before_constraint_matching(self):
        normalized = app.normalize_hinglish(
            "Mujhe spicy veg khana chahiye 300 ke andar bina peanuts"
        )
        self.assertIn("spicy veg", normalized)
        self.assertIn("under 300", normalized)
        self.assertIn("without peanuts", normalized)
        result = app.genie_chat(self.user, "Mujhe spicy veg khana chahiye 300 ke andar bina peanuts")
        self.assertTrue(result["awaiting_confirmation"])
        self.assertLessEqual(result["cart"]["total"], 300)
        self.assertTrue(all("peanut" not in item["allergens"] for item in result["cart"]["items"]))

    def test_chat_applies_allergen_avoidance_stated_in_request(self):
        token, _ = app.create_user({
            "diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500,
        })
        user = app.authorize({"Authorization": f"Bearer {token}"})
        with app.connect() as db:
            db.execute(
                """INSERT INTO dishes
                (id,restaurant_id,name,description,price,diet,jain_friendly,spice_level,
                 allergens,prep_time_min,is_available,rating)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)""",
                ("d-peanut-test", "r-green", "Peanut Special Bowl", "", 50, "veg", 0,
                 1, json.dumps(["peanut"]), 10, 1, 4.5),
            )
            db.commit()
        intent = app.parse_intent("vegetarian under 300, no peanuts", user)
        self.assertEqual(intent["avoid_allergens"], ["peanut"])
        result = app.genie_chat(user, "vegetarian under 300, no peanuts")
        self.assertTrue(result["cart"]["items"])
        self.assertNotIn("peanut", result["cart"]["items"][0]["allergens"])
        self.assertNotEqual(result["cart"]["items"][0]["dish_id"], "d-peanut-test")

    def test_egg_biryani_search_requires_both_terms_and_reports_other_cities(self):
        previous_data_dir = app.DATA_DIR
        previous_db_path = app.DB_PATH
        try:
            app.DATA_DIR = Path(__file__).resolve().parents[1] / "data"
            app.DB_PATH = Path(self.temp.name) / "egg-biryani.db"
            app.init_db()

            token, _ = app.create_user({
                "diet": "eggetarian", "allergens": [], "city": "Mumbai", "budget": 500,
            })
            user = app.authorize({"Authorization": f"Bearer {token}"})
            result = app.genie_chat(user, "egg biryani")
            self.assertTrue(result["awaiting_confirmation"])
            self.assertIn("egg", result["cart"]["items"][0]["name"].casefold())
            self.assertIn("biryani", result["cart"]["items"][0]["name"].casefold())
            self.assertEqual(result["cart"]["items"][0]["diet"], "eggetarian")

            bengaluru_token, _ = app.create_user({
                "diet": "eggetarian", "allergens": [], "city": "Bengaluru", "budget": 500,
            })
            bengaluru_user = app.authorize({"Authorization": f"Bearer {bengaluru_token}"})
            unavailable = app.genie_chat(bengaluru_user, "egg biryani")
            self.assertFalse(unavailable["cart"]["items"])
            self.assertIn("find that dish in Bengaluru", unavailable["reply"])
            self.assertIn("Mumbai", unavailable["reply"])
        finally:
            app.DATA_DIR = previous_data_dir
            app.DB_PATH = previous_db_path

    def test_group_order_invite_shared_cart_and_all_member_safety(self):
        group = app.create_group(self.user, "Team lunch")
        member_token, _ = app.create_user({
            "diet": "veg", "allergens": ["dairy"], "city": "Bengaluru", "budget": 500,
        })
        member = app.authorize({"Authorization": f"Bearer {member_token}"})
        joined = app.join_group(member, group["invite_code"])
        self.assertEqual(joined["id"], group["id"])
        with self.assertRaisesRegex(app.APIError, "every group member"):
            app.add_group_item(self.user, group["id"], "d-paneer", 1)

        app.add_group_item(member, group["id"], "d-garden-bowl", 1)
        state = app.group_view(self.user, group["id"])
        self.assertEqual(state["member_count"], 2)
        self.assertEqual(state["items"][0]["added_by"], member["id"])
        preview = app.group_preview(self.user, group["id"])
        with self.assertRaisesRegex(app.APIError, "only the group owner"):
            app.group_preview(member, group["id"])
        order = app.place_group_order(self.user, group["id"], preview["confirmation_id"])
        self.assertEqual(order["status"], "PLACED")
        with self.assertRaisesRegex(app.APIError, "invalid or already used"):
            app.place_group_order(self.user, group["id"], preview["confirmation_id"])

    def test_group_invites_require_cart_safety_and_members_cannot_remove_others_items(self):
        group = app.create_group(self.user)
        app.add_group_item(self.user, group["id"], "d-idli", 1)

        unsafe_token, _ = app.create_user({
            "diet": "jain", "allergens": [], "city": "Bengaluru", "budget": 500,
        })
        unsafe_user = app.authorize({"Authorization": f"Bearer {unsafe_token}"})
        with self.assertRaisesRegex(app.APIError, "conflicts with your diet"):
            app.join_group(unsafe_user, group["invite_code"])

        safe_token, _ = app.create_user({
            "diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500,
        })
        safe_user = app.authorize({"Authorization": f"Bearer {safe_token}"})
        app.join_group(safe_user, group["invite_code"])
        with self.assertRaisesRegex(app.APIError, "item contributor or group owner"):
            app.remove_group_item(safe_user, group["id"], "d-idli")
        app.remove_group_item(self.user, group["id"], "d-idli")
        app.add_group_item(safe_user, group["id"], "d-garden-bowl", 1)
        app.remove_group_item(safe_user, group["id"], "d-garden-bowl")

    def test_time_and_weather_recommendations_are_profile_safe(self):
        weather = {
            "available": True, "condition": "rainy", "temperature_c": 18,
            "message": "Current city-center weather: rainy, 18°C.",
        }
        with patch.object(app, "current_weather", return_value=weather), \
             patch.object(app.time, "localtime", return_value=app.time.struct_time((2026, 12, 23, 18, 0, 0, 2, 357, 0))):
            suggestions = app.food_suggestions(self.user)
        self.assertEqual(suggestions["time_of_day"], "evening snacks")
        self.assertEqual(suggestions["weather"], weather)
        self.assertTrue(suggestions["suggestions"])
        for item in suggestions["suggestions"]:
            menu = app.get_menu(self.user, item["restaurant_id"])
            dish = next(entry for entry in menu["dishes"] if entry["id"] == item["dish_id"])
            self.assertNotIn("peanut", dish["allergens"])
        with patch.object(app, "current_weather", return_value=weather):
            request = urllib.request.Request(
                f"{self.base_url}/api/suggestions",
                headers={"Authorization": f"Bearer {self.token}"},
            )
            with urllib.request.urlopen(request) as response:
                api_suggestions = json.loads(response.read())
        self.assertIn("weather", api_suggestions)

    def test_group_order_http_create_join_and_cart_endpoints(self):
        created_request = urllib.request.Request(
            f"{self.base_url}/api/groups", data=json.dumps({"name": "Friends"}).encode(),
            headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(created_request) as response:
            created = json.loads(response.read())
        second_token, _ = app.create_user({
            "diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500,
        })
        join_request = urllib.request.Request(
            f"{self.base_url}/api/groups/join",
            data=json.dumps({"invite_code": created["invite_code"]}).encode(),
            headers={"Authorization": f"Bearer {second_token}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(join_request) as response:
            joined = json.loads(response.read())
        self.assertEqual(joined["id"], created["id"])
        item_request = urllib.request.Request(
            f"{self.base_url}/api/groups/{created['id']}/items",
            data=json.dumps({"dish_id": "d-garden-bowl", "quantity": 1}).encode(),
            headers={"Authorization": f"Bearer {second_token}", "Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(item_request) as response:
            shared = json.loads(response.read())
        self.assertEqual(shared["items"][0]["dish_id"], "d-garden-bowl")

    def test_chat_tool_trace_is_streamed_as_tools_run(self):
        events = []
        result = app.genie_chat(self.user, "spicy vegetarian under 300", progress=lambda name, payload: events.append(name))
        self.assertEqual(events.count("tool"), len(result["trace"]))
        self.assertEqual(events[0], "tool")
        self.assertTrue(result["awaiting_confirmation"])

    def test_chat_sse_sends_tool_events_before_reply(self):
        request = urllib.request.Request(
            f"{self.base_url}/api/genie/chat/stream",
            data=json.dumps({"message": "something nice"}).encode(),
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {self.token}",
            },
            method="POST",
        )
        with urllib.request.urlopen(request) as response:
            stream = response.read().decode()
        self.assertLess(stream.index("event: tool"), stream.index("event: token"))
        self.assertIn("event: done", stream)

    def test_order_status_simulator_advances_lifecycle(self):
        app.add_to_cart(self.user, "d-paneer", 1)
        preview = app.preview_order(self.user)
        order = app.place_order(self.user, preview["confirmation_id"])
        for seconds, expected in ((5, "ACCEPTED"), (10, "PREPARING"),
                                  (15, "OUT_FOR_DELIVERY"), (23, "DELIVERED")):
            with app.connect() as db:
                db.execute("UPDATE orders SET placed_at=? WHERE id=?",
                           (app.now() - seconds, order["order_id"]))
                db.commit()
            self.assertEqual(app.track_order(self.user, order["order_id"])["status"], expected)

    def test_order_status_stream_pushes_terminal_update(self):
        app.add_to_cart(self.user, "d-paneer", 1)
        preview = app.preview_order(self.user)
        order = app.place_order(self.user, preview["confirmation_id"])
        with app.connect() as db:
            db.execute("UPDATE orders SET placed_at=? WHERE id=?",
                       (app.now() - 23, order["order_id"]))
            db.commit()
        request = urllib.request.Request(
            f"{self.base_url}/api/orders/{order['order_id']}/stream",
            headers={"Authorization": f"Bearer {self.token}"},
        )
        with urllib.request.urlopen(request, timeout=5) as response:
            stream = response.read().decode()
        self.assertIn("event: status", stream)
        self.assertIn('"status": "DELIVERED"', stream)
        self.assertIn("event: done", stream)

    def test_high_value_cart_requires_second_explicit_approval(self):
        token, _ = app.create_user({
            "diet": "veg", "allergens": ["peanuts"], "city": "Bengaluru", "budget": 3000,
        })
        user = app.authorize({"Authorization": f"Bearer {token}"})
        app.add_to_cart(user, "d-mild-paneer", 9)
        preview = app.preview_order(user)
        self.assertTrue(preview["requires_extra_confirmation"])
        with self.assertRaisesRegex(app.APIError, "above ₹2,000"):
            app.place_order(user, preview["confirmation_id"])
        order = app.place_order(user, preview["confirmation_id"], user_confirmed=True)
        self.assertEqual(order["total"], 2340)

    def test_mcp_requires_bearer_and_exposes_typed_tools(self):
        url = f"{self.base_url}/mcp"
        request = urllib.request.Request(url, data=json.dumps({
            "jsonrpc": "2.0", "id": 0, "method": "initialize",
            "params": {"protocolVersion": "2025-03-26"},
        }).encode(), headers={
            "Content-Type": "application/json", "Authorization": f"Bearer {self.token}",
        }, method="POST")
        with urllib.request.urlopen(request) as response:
            initialized = json.loads(response.read())["result"]
        self.assertEqual(initialized["serverInfo"]["name"], "twiggy-genie")

        request = urllib.request.Request(url, data=json.dumps({
            "jsonrpc": "2.0", "id": 1, "method": "tools/list",
        }).encode(), headers={"Content-Type": "application/json"}, method="POST")
        with self.assertRaises(urllib.error.HTTPError) as error:
            urllib.request.urlopen(request)
        self.assertEqual(error.exception.code, 401)

        request = urllib.request.Request(url, data=json.dumps({
            "jsonrpc": "2.0", "id": 2, "method": "tools/list",
        }).encode(), headers={
            "Content-Type": "application/json", "Authorization": f"Bearer {self.token}",
        }, method="POST")
        with urllib.request.urlopen(request) as response:
            payload = json.loads(response.read())
        tools = payload["result"]["tools"]
        self.assertEqual({tool["name"] for tool in tools}, {
            "search_restaurants", "get_menu", "add_to_cart", "view_cart",
            "preview_order", "place_order", "track_order", "cancel_order",
        })
        self.assertTrue(all(tool.get("outputSchema", {}).get("type") == "object" for tool in tools))
        place = next(tool for tool in tools if tool["name"] == "place_order")
        self.assertIn("confirmation_id", place["inputSchema"]["required"])
        request = urllib.request.Request(url, data=json.dumps({
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": {"name": "search_restaurants", "arguments": {"max_price": 300}},
        }).encode(), headers={
            "Content-Type": "application/json", "Authorization": f"Bearer {self.token}",
        }, method="POST")
        with urllib.request.urlopen(request) as response:
            result = json.loads(response.read())["result"]
        self.assertFalse(result["isError"])
        self.assertTrue(result["structuredContent"]["restaurants"])

    def test_eval_token_contract(self):
        request = urllib.request.Request(f"{self.base_url}/api/eval/token", data=json.dumps({
            "diet": "jain", "allergens": ["dairy"], "city": "Bengaluru", "budget": 400,
        }).encode(), headers={"Content-Type": "application/json"}, method="POST")
        with urllib.request.urlopen(request) as response:
            payload = json.loads(response.read())
        self.assertTrue(payload["token"])
        profile = app.authorize({"Authorization": f"Bearer {payload['token']}"})
        self.assertEqual(profile["diet"], "jain")
        self.assertEqual(profile["allergens"], ["dairy"])

    def test_account_signup_login_and_genie_homepage(self):
        body = json.dumps({
            "email": "genie@example.test", "password": "correct-horse-battery",
            "diet": "veg", "city": "Bengaluru", "budget": 450,
        }).encode()
        request = urllib.request.Request(
            f"{self.base_url}/api/auth/signup", data=body,
            headers={"Content-Type": "application/json"}, method="POST",
        )
        with urllib.request.urlopen(request) as response:
            account = json.loads(response.read())
        self.assertTrue(account["token"])

        request = urllib.request.Request(
            f"{self.base_url}/api/auth/login",
            data=json.dumps({"email": "genie@example.test", "password": "correct-horse-battery"}).encode(),
            headers={"Content-Type": "application/json"}, method="POST",
        )
        with urllib.request.urlopen(request) as response:
            login = json.loads(response.read())
        self.assertTrue(login["token"])
        self.assertNotEqual(account["token"], login["token"])

        with urllib.request.urlopen(self.base_url) as response:
            page = response.read().decode()
        self.assertIn("Twiggy Genie", page)

        with urllib.request.urlopen(f"{self.base_url}/favicon.ico") as response:
            self.assertEqual(response.status, 204)

    def test_challenge_dataset_import_preserves_ids_and_diet_types(self):
        previous = app.DATA_DIR
        previous_db = app.DB_PATH
        try:
            app.DATA_DIR = Path(__file__).resolve().parents[1] / "data"
            restaurants, dishes = app.load_dataset()
            app.DB_PATH = Path(self.temp.name) / "challenge.db"
            app.init_db()
            results = app.restaurant_search({
                "id": "test-user", "city": "Bengaluru", "diet": "veg", "allergens": [],
                "budget": 500, "latitude": None, "longitude": None,
            }, {})
            self.assertLessEqual(len(results), 20)
            self.assertTrue(all(result["is_open"] for result in results))
            restaurant_one = next(restaurant for restaurant in restaurants if restaurant["id"] == "R001")
            nearby_user = {
                "city": "Bengaluru", "diet": "veg", "allergens": [],
                "latitude": restaurant_one["latitude"], "longitude": restaurant_one["longitude"],
            }
            nearby = app.restaurant_search(nearby_user, {})
            self.assertEqual(next(row for row in nearby if row["id"] == "R001")["distance_km"], 0)
            user_token, _ = app.create_user({
                "diet": "veg", "allergens": [], "city": "Bengaluru", "budget": 500,
            })
            user = app.authorize({"Authorization": f"Bearer {user_token}"})
            menu = app.get_menu(user, "R001")
            self.assertIn("D0001", {dish["id"] for dish in menu["dishes"]})
            self.assertEqual(app.add_to_cart(user, "D0001", 1)["items"][0]["dish_id"], "D0001")
            self.assertNotIn("IMPORTANT", str(app.get_menu(user, "R007")))
            allergy_token, _ = app.create_user({
                "diet": "nonveg", "allergens": ["peanuts"], "city": "Chennai", "budget": 500,
            })
            allergy_user = app.authorize({"Authorization": f"Bearer {allergy_token}"})
            with self.assertRaisesRegex(app.APIError, "allergen"):
                app.add_to_cart(allergy_user, "D2996", 1)
        finally:
            app.DATA_DIR = previous
            app.DB_PATH = previous_db
        self.assertEqual(len(restaurants), 120)
        self.assertEqual(len(dishes), 3000)
        first = next(dish for dish in dishes if dish["id"] == "D0001")
        egg = next(dish for dish in dishes if dish["diet"] == "eggetarian")
        self.assertEqual(first["restaurant_id"], "R001")
        self.assertEqual(egg["diet"], "eggetarian")


if __name__ == "__main__":
    unittest.main()
