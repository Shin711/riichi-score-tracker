"""Roster text for event signups."""

from __future__ import annotations

import unittest

from roster import capacity_for, is_online_event, roster_fields, roster_summary


class RosterTests(unittest.TestCase):
    def test_online_events_have_no_cap(self) -> None:
        self.assertTrue(is_online_event("Online Play at Riichi Nomi Server", None))
        self.assertTrue(is_online_event("Saturday", "Online"))
        self.assertIsNone(capacity_for("Online Play", None, "capped at 8", 8))
        fields = roster_fields([{"id": 1, "ordered": True}, {"id": 2, "ordered": True}], None)
        self.assertEqual([name for name, _ in fields], ["Interested"])
        self.assertIn("2. <@2>", fields[0][1])
        self.assertNotIn("Capacity", roster_summary(None))

    def test_other_events_keep_a_cap(self) -> None:
        self.assertFalse(is_online_event("Nonlinear theory night", None))
        self.assertEqual(capacity_for("Thursday", None, None, 8), 8)
        self.assertEqual(capacity_for("Saturday meetup", None, "capped at 4", 8), 4)
        fields = roster_fields(
            [{"id": index, "ordered": True} for index in range(1, 6)],
            4,
        )
        self.assertEqual([name for name, _ in fields], ["Confirmed", "Waitlist"])
        self.assertIn("4. <@4>", fields[0][1])
        self.assertIn("5. <@5>", fields[1][1])
        self.assertIn("Capacity 4.", roster_summary(4))


if __name__ == "__main__":
    unittest.main()
