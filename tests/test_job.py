"""Job 数据模型序列化/反序列化测试。"""

from datetime import datetime

from lumi.agents.cron.models import Job, Schedule, ScheduleType


class TestJobSerialization:
    """Job to_dict / from_dict round-trip 测试。"""

    def _make_job(self) -> Job:
        return Job(
            id="abc123def456",
            name="每日摘要",
            schedule=Schedule(type=ScheduleType.CRON, value="0 9 * * *"),
            prompt="请汇总今天的待办事项",
            enabled=True,
            created_at=datetime(2025, 1, 15, 8, 0, 0).astimezone(),
        )

    def test_to_dict_structure(self) -> None:
        d = self._make_job().to_dict()
        assert d["id"] == "abc123def456"
        assert d["name"] == "每日摘要"
        assert d["schedule"] == {"type": "cron", "value": "0 9 * * *"}
        assert d["prompt"] == "请汇总今天的待办事项"
        assert d["enabled"] is True
        assert d["created_at"].startswith("2025-01-15T08:00:00")  # 带本地偏移

    def test_from_dict(self) -> None:
        data = {
            "id": "abc123def456",
            "name": "每日摘要",
            "schedule": {"type": "cron", "value": "0 9 * * *"},
            "prompt": "请汇总今天的待办事项",
            "enabled": True,
            "created_at": "2025-01-15T08:00:00",
            "consecutive_errors": 2,
        }
        job = Job.from_dict(data)
        assert job.id == "abc123def456"
        assert job.name == "每日摘要"
        assert job.schedule == Schedule(type=ScheduleType.CRON, value="0 9 * * *")
        assert job.prompt == "请汇总今天的待办事项"
        assert job.enabled is True
        # 存量 naive 值按本地时间解释
        assert job.created_at == datetime(2025, 1, 15, 8, 0, 0).astimezone()

    def test_from_dict_defaults_optional_fields(self) -> None:
        """enabled 缺失时使用默认值。"""
        data = {
            "id": "x",
            "name": "n",
            "schedule": {"type": "interval", "value": "5m"},
            "prompt": "p",
            "created_at": "2025-01-01T00:00:00",
        }
        job = Job.from_dict(data)
        assert job.enabled is True

    def test_round_trip_all_schedule_types(self) -> None:
        """三种调度类型都能正确 round-trip。"""
        for stype, sval in [
            (ScheduleType.AT, "2025-06-15T10:30:00"),
            (ScheduleType.INTERVAL, "2h"),
            (ScheduleType.CRON, "*/5 * * * *"),
        ]:
            job = Job(
                name="test",
                schedule=Schedule(type=stype, value=sval),
                prompt="p",
            )
            restored = Job.from_dict(job.to_dict())
            assert restored.schedule.type == stype
            assert restored.schedule.value == sval
