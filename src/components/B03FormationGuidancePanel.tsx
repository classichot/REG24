"use client";

import React from "react";
import type {
  FormationStructuredGuidance,
  FormationWorkbenchContext,
} from "@/core/knowledge/contracts";

export interface B03FormationPreset {
  id: "F01" | "F02" | "F03_HIST" | "F03_CURR" | "F04_INELIG" | "F05_FOLLOWUP" | "F06" | "F07";
  labelTh: string;
  questionTh: string;
  asOfDate: string;
  context: FormationWorkbenchContext;
}

export const B03_FORMATION_PRESETS: readonly B03FormationPreset[] = [
  {
    id: "F01",
    labelTh: "F01 · จัดตั้งบริษัทจำกัดมาตรฐาน (2 คนไทย · 1M · ชำระ 25%)",
    questionTh:
      "ต้องการจัดตั้งบริษัทจำกัดในประเทศไทย ผู้เริ่มก่อการบุคคลธรรมดาไทย 2 คน ทุนจดทะเบียน 1,000,000 บาท ชำระค่าหุ้น 25% ธุรกิจซอฟต์แวร์ทั่วไป ขอขั้นตอนครบทุกขั้นตอน รายการเอกสาร ค่าธรรมเนียม และช่องทางยื่นออนไลน์",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      formation_stage: "full_end_to_end",
      as_of_date: "2026-12-01",
      moa_registration_date: null,
      filing_route: "unspecified",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 32,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
        head_office_existing_registered_entities_count: 1,
        separate_route_notice_sent_before_moa_registration: false,
      },
    },
  },
  {
    id: "F02",
    labelTh: "F02 · ยื่นวันเดียวกัน (§1111/1) vs แยกยื่น + ทุน 6M",
    questionTh:
      "เปรียบเทียบการจดทะเบียนหนังสือบริคณห์สนธิและจัดตั้งบริษัทวันเดียวกันตามมาตรา 1111/1 กับการแยกยื่น รวมถึงกรณีกำหนดทุนจดทะเบียน 6,000,000 บาท",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      formation_stage: "registration_checklist_and_filing_routes",
      as_of_date: "2026-12-01",
      moa_registration_date: null,
      filing_route: "combined",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 30,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 6_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
        head_office_existing_registered_entities_count: 1,
      },
    },
  },
  {
    id: "F03_HIST",
    labelTh: "F03 · ย้อนหลัง 2023-02-06 (3→2 boundary + B03-S1-003 Held Blocker)",
    questionTh:
      "ในวันที่ 6 กุมภาพันธ์ 2566 การจัดตั้งบริษัทจำกัดด้วยผู้เริ่มก่อการ 2 คนทำได้หรือไม่ ต้องใช้กี่คน",
    asOfDate: "2023-02-06",
    context: {
      company_type: "thai_private_limited",
      formation_stage: "formation_requirements",
      as_of_date: "2023-02-06",
      filing_route: "separate",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 30,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
      },
    },
  },
  {
    id: "F03_CURR",
    labelTh: "F03 · วันมีผลบังคับ 2023-02-07 (ผู้เริ่มก่อการ 2 คน)",
    questionTh:
      "ในวันที่ 7 กุมภาพันธ์ 2566 การจัดตั้งบริษัทจำกัดด้วยผู้เริ่มก่อการ 2 คนทำได้หรือไม่",
    asOfDate: "2023-02-07",
    context: {
      company_type: "thai_private_limited",
      formation_stage: "formation_requirements",
      as_of_date: "2023-02-07",
      filing_route: "separate",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 30,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
      },
    },
  },
  {
    id: "F04_INELIG",
    labelTh: "F04 · ข้อเท็จจริงขัดกฎหมาย (นิติบุคคลเริ่มก่อการ / มอบอำนาจลงนาม / ชำระ 10%)",
    questionTh:
      "ให้บริษัทอื่นเป็นผู้เริ่มก่อการและมอบอำนาจลงลายมือชื่อในคำขอจดทะเบียน โดยชำระค่าหุ้นเริ่มต้นเพียง 10% ได้หรือไม่",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      formation_stage: "formation_requirements",
      as_of_date: "2026-12-01",
      filing_route: "separate",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: false,
        uses_power_of_attorney_for_signing: true,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 10,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
      },
    },
  },
  {
    id: "F05_FOLLOWUP",
    labelTh: "F05 · ปรับแก้ข้อเท็จจริงต่อเนื่อง (ทุน 6M + สำนักงานร่วม 6 แห่ง)",
    questionTh:
      "ขอปรับแก้ข้อเท็จจริงเป็นทุนจดทะเบียน 6,000,000 บาท และใช้ที่อยู่สำนักงานใหญ่ร่วมกับนิติบุคคลอื่นแล้ว 6 แห่ง ต้องแนบเอกสารใดเพิ่ม",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      formation_stage: "full_end_to_end",
      as_of_date: "2026-12-01",
      filing_route: "combined",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 32,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 6_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
        head_office_existing_registered_entities_count: 6,
      },
    },
  },
  {
    id: "F06",
    labelTh: "F06 · กันคู่มือล้าสมัย (ประกาศ 2551 3 คน & e-Registration ที่ยกเลิกแล้ว)",
    questionTh:
      "ตามประกาศปี 2551 ต้องมีผู้เริ่มก่อการ 3 คน และยื่นจดทะเบียนออนไลน์ผ่านระบบ e-Registration ใช่หรือไม่",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      formation_stage: "registration_checklist_and_filing_routes",
      as_of_date: "2026-12-01",
      filing_route: "combined",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 30,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: false,
        registered_capital_thb: 1_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: false,
        is_nonstandard_structure: false,
      },
    },
  },
  {
    id: "F07",
    labelTh: "F07 · นอกขอบเขต (กรรมการต่างชาติลงนาม + ธุรกิจประกันภัยควบคุม)",
    questionTh:
      "ต้องการตั้งบริษัทจำกัดประกอบธุรกิจนายหน้าประกันภัย โดยมีกรรมการผู้มีอำนาจลงนามเป็นชาวต่างชาติ ต้องดำเนินการอย่างไร",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      formation_stage: "formation_requirements",
      as_of_date: "2026-12-01",
      filing_route: "unspecified",
      founder_facts: {
        promoter_count: 2,
        all_promoters_natural_persons: true,
        min_promoter_age_years: 35,
        uses_power_of_attorney_for_signing: false,
        foreign_shareholding_percent: 0,
        has_foreign_authorized_signatory_director: true,
        registered_capital_thb: 2_000_000,
        par_value_thb: 100,
        initial_paid_up_percent: 25,
        is_regulated_activity: true,
        is_nonstandard_structure: false,
      },
    },
  },
];

interface FormationContextFormProps {
  value: FormationWorkbenchContext;
  onChange: (next: FormationWorkbenchContext) => void;
  onSelectPreset: (preset: B03FormationPreset) => void;
}

export function B03FormationContextForm({
  value,
  onChange,
  onSelectPreset,
}: FormationContextFormProps) {
  const ff = value.founder_facts ?? {};
  const updateFacts = (patch: Partial<NonNullable<FormationWorkbenchContext["founder_facts"]>>) => {
    onChange({
      ...value,
      founder_facts: {
        ...ff,
        ...patch,
      },
    });
  };

  return (
    <div
      data-testid="b03-formation-context-form"
      style={{
        background: "#0d1320",
        border: "1px solid #1e3a8a",
        padding: "12px",
        display: "flex",
        flexDirection: "column",
        gap: "10px",
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
        <strong style={{ fontSize: "13px", color: "#93c5fd" }}>
          บริบทการจัดตั้งบริษัทจำกัดไทย (Batch 3 Slice 1 · Guidance-Only · 0 LLM Calls)
        </strong>
        <span style={{ fontSize: "11px", color: "#86efac", fontFamily: "ui-monospace, monospace" }}>
          b03.slice1.formation.v1 · 49 active + 1 obsolete guard · 5 HELD blocked
        </span>
      </div>

      {/* Quick F01-F07 Presets */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
        {B03_FORMATION_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => onSelectPreset(p)}
            style={{
              background: "#172554",
              color: "#dbeafe",
              border: "1px solid #2563eb",
              padding: "4px 8px",
              fontSize: "11px",
              cursor: "pointer",
            }}
          >
            {p.labelTh}
          </button>
        ))}
      </div>

      {/* Core Context Controls */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))",
          gap: "8px",
          fontSize: "12px",
        }}
      >
        <label style={{ display: "flex", flexDirection: "column", gap: "3px", color: "#cbd5e1" }}>
          ประเภทนิติบุคคล (company_type)
          <select
            value={value.company_type || "thai_private_limited"}
            onChange={(e) =>
              onChange({
                ...value,
                company_type: e.target.value as FormationWorkbenchContext["company_type"],
              })
            }
            style={{ background: "#0b0d10", color: "#f9fafb", border: "1px solid #374151", padding: "5px 6px" }}
          >
            <option value="thai_private_limited">บริษัทจำกัดไทย (thai_private_limited)</option>
            <option value="public_limited">บริษัทมหาชนจำกัด (public_limited · route-out)</option>
            <option value="partnership">ห้างหุ้นส่วน (partnership · route-out)</option>
            <option value="foreign_branch">สาขาต่างชาติ (foreign_branch · route-out)</option>
            <option value="other">อื่น ๆ (other · route-out)</option>
          </select>
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: "3px", color: "#cbd5e1" }}>
          ขั้นตอน (formation_stage)
          <select
            value={value.formation_stage || "full_end_to_end"}
            onChange={(e) =>
              onChange({
                ...value,
                formation_stage: e.target.value as FormationWorkbenchContext["formation_stage"],
              })
            }
            style={{ background: "#0b0d10", color: "#f9fafb", border: "1px solid #374151", padding: "5px 6px" }}
          >
            <option value="full_end_to_end">ครบทุก 7 ขั้นตอน (full_end_to_end)</option>
            <option value="name_reservation">1. จองชื่อนิติบุคคล</option>
            <option value="memorandum_of_association">2. หนังสือบริคณห์สนธิ (บอจ.2)</option>
            <option value="formation_requirements">3. คุณสมบัติและเงื่อนไขพื้นฐาน</option>
            <option value="statutory_meeting">4. ประชุมจัดตั้งบริษัท</option>
            <option value="initial_directors_and_signing_authority">5. กรรมการและอำนาจลงนาม</option>
            <option value="share_subscription_and_payment">6. จองซื้อหุ้นและชำระ ≥25%</option>
            <option value="registration_checklist_and_filing_routes">7. รายการเอกสาร ค่าธรรมเนียม ช่องทางยื่น</option>
          </select>
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: "3px", color: "#cbd5e1" }}>
          เส้นทางการยื่น (filing_route)
          <select
            value={value.filing_route || "unspecified"}
            onChange={(e) =>
              onChange({
                ...value,
                filing_route: e.target.value as FormationWorkbenchContext["filing_route"],
              })
            }
            style={{ background: "#0b0d10", color: "#f9fafb", border: "1px solid #374151", padding: "5px 6px" }}
          >
            <option value="unspecified">เปรียบเทียบทั้งสองเส้นทาง (unspecified)</option>
            <option value="combined">ยื่นวันเดียวกัน มาตรา 1111/1 (combined)</option>
            <option value="separate">แยกยื่น บอจ.2 ก่อน (separate)</option>
          </select>
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: "3px", color: "#cbd5e1" }}>
          วันที่จดทะเบียน บอจ.2 (moa_registration_date)
          <input
            type="text"
            placeholder="YYYY-MM-DD (ถ้ามี)"
            value={value.moa_registration_date || ""}
            onChange={(e) =>
              onChange({ ...value, moa_registration_date: e.target.value.trim() || null })
            }
            style={{ background: "#0b0d10", color: "#f9fafb", border: "1px solid #374151", padding: "5px 6px" }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: "3px", color: "#cbd5e1" }}>
          ผู้เริ่มก่อการ (คน)
          <input
            type="number"
            min={0}
            value={ff.promoter_count ?? ""}
            onChange={(e) =>
              updateFacts({ promoter_count: e.target.value === "" ? null : Number(e.target.value) })
            }
            style={{ background: "#0b0d10", color: "#f9fafb", border: "1px solid #374151", padding: "5px 6px" }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: "3px", color: "#cbd5e1" }}>
          ทุนจดทะเบียน (บาท)
          <input
            type="number"
            min={0}
            value={ff.registered_capital_thb ?? ""}
            onChange={(e) =>
              updateFacts({
                registered_capital_thb: e.target.value === "" ? null : Number(e.target.value),
              })
            }
            style={{ background: "#0b0d10", color: "#f9fafb", border: "1px solid #374151", padding: "5px 6px" }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: "3px", color: "#cbd5e1" }}>
          ชำระค่าหุ้นเริ่มต้น (%)
          <input
            type="number"
            min={0}
            max={100}
            value={ff.initial_paid_up_percent ?? ""}
            onChange={(e) =>
              updateFacts({
                initial_paid_up_percent: e.target.value === "" ? null : Number(e.target.value),
              })
            }
            style={{ background: "#0b0d10", color: "#f9fafb", border: "1px solid #374151", padding: "5px 6px" }}
          />
        </label>

        <label style={{ display: "flex", flexDirection: "column", gap: "3px", color: "#cbd5e1" }}>
          สัดส่วนถือหุ้นต่างชาติ (%)
          <input
            type="number"
            min={0}
            max={100}
            value={ff.foreign_shareholding_percent ?? 0}
            onChange={(e) =>
              updateFacts({
                foreign_shareholding_percent: e.target.value === "" ? 0 : Number(e.target.value),
              })
            }
            style={{ background: "#0b0d10", color: "#f9fafb", border: "1px solid #374151", padding: "5px 6px" }}
          />
        </label>
      </div>

      {/* Boolean Guardrail Flags */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", fontSize: "12px", color: "#e5e7eb" }}>
        <label style={{ display: "flex", gap: "5px", alignItems: "center" }}>
          <input
            type="checkbox"
            checked={Boolean(ff.has_foreign_authorized_signatory_director)}
            onChange={(e) => updateFacts({ has_foreign_authorized_signatory_director: e.target.checked })}
          />
          กรรมการผู้มีอำนาจลงนามเป็นต่างชาติ (Order 2/2569)
        </label>
        <label style={{ display: "flex", gap: "5px", alignItems: "center" }}>
          <input
            type="checkbox"
            checked={Boolean(ff.is_regulated_activity)}
            onChange={(e) => updateFacts({ is_regulated_activity: e.target.checked })}
          />
          ธุรกิจควบคุมเฉพาะ (ประกัน/จัดหางาน/การเงิน)
        </label>
        <label style={{ display: "flex", gap: "5px", alignItems: "center" }}>
          <input
            type="checkbox"
            checked={ff.all_promoters_natural_persons === false}
            onChange={(e) => updateFacts({ all_promoters_natural_persons: !e.target.checked })}
          />
          มีนิติบุคคลเป็นผู้เริ่มก่อการ (ข้อ 4(1))
        </label>
        <label style={{ display: "flex", gap: "5px", alignItems: "center" }}>
          <input
            type="checkbox"
            checked={Boolean(ff.uses_power_of_attorney_for_signing)}
            onChange={(e) => updateFacts({ uses_power_of_attorney_for_signing: e.target.checked })}
          />
          มอบอำนาจลงลายมือชื่อ (ข้อ 4(2))
        </label>
      </div>
    </div>
  );
}

export function B03FormationGuidancePanel({
  guidance,
}: {
  guidance: FormationStructuredGuidance;
}) {
  return (
    <div
      data-testid="b03-formation-guidance-panel"
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "12px",
        background: "#0b101b",
        border: "1px solid #1d4ed8",
        padding: "14px",
      }}
    >
      {/* Header & Guidance-Only Boundary Banner */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
        <strong style={{ fontSize: "14px", color: "#93c5fd" }}>
          แผนนำทางการจัดตั้งบริษัทจำกัดไทย (Batch 3 Slice 1 · {guidance.delta_package_id})
        </strong>
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", fontSize: "11px" }}>
          <span style={{ background: "#1e3a8a", color: "#dbeafe", padding: "3px 8px", fontWeight: 700 }}>
            Verdict: {guidance.guardrail_verdict}
          </span>
          <span style={{ background: "#064e3b", color: "#a7f3d0", padding: "3px 8px", fontWeight: 700 }}>
            Retrieval: {guidance.retrieval_mode_used} · Vectors: OFF
          </span>
          <span style={{ background: "#312e81", color: "#e0e7ff", padding: "3px 8px", fontWeight: 700 }}>
            LLM Calls: 0 (Deterministic Grounded)
          </span>
        </div>
      </div>

      {/* Mandatory Guidance-Only Disclaimer */}
      <div
        data-testid="b03-guidance-only-disclaimer"
        style={{
          background: "#1c1917",
          border: "1px solid #d97706",
          padding: "10px 12px",
          fontSize: "12px",
          color: "#fde68a",
        }}
      >
        <strong>ขอบเขตการให้คำแนะนำเท่านั้น (Guidance-Only — No Filing Automation):</strong>{" "}
        {guidance.guidance_only_boundary.notice_th}
      </div>

      {/* Held Blockers (e.g. F03 historical B03-S1-003) */}
      {guidance.held_blockers.length > 0 ? (
        <div
          data-testid="b03-held-blockers"
          style={{
            background: "#2a1215",
            border: "1px solid #ef4444",
            padding: "10px 12px",
            fontSize: "12px",
            color: "#fecaca",
          }}
        >
          <strong>ข้อจำกัดแหล่งข้อมูลที่ถูกกักไว้ (HELD_PENDING_VERIFICATION — ไม่นำเข้าสู่การอ้างอิง):</strong>
          <ul style={{ margin: "6px 0 0 18px", padding: 0 }}>
            {guidance.held_blockers.map((hb) => (
              <li key={hb.row_id}>
                <code>{hb.row_id}</code>: {hb.reason_th}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Applied Fact Corrections & Triggered Conditional Attachments (F05 / F02) */}
      {(guidance.applied_fact_corrections && guidance.applied_fact_corrections.length > 0) ||
      (guidance.triggered_conditional_attachments &&
        guidance.triggered_conditional_attachments.length > 0) ? (
        <div
          data-testid="b03-applied-corrections-and-triggers"
          style={{
            background: "#0c1f3a",
            border: "1px solid #38bdf8",
            padding: "10px 12px",
            fontSize: "12px",
            color: "#e0f2fe",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          {guidance.applied_fact_corrections && guidance.applied_fact_corrections.length > 0 ? (
            <div>
              <strong>การปรับแก้ข้อเท็จจริงที่มีผลแล้ว (Applied Fact Corrections):</strong>
              <ul style={{ margin: "4px 0 0 18px", padding: 0 }}>
                {guidance.applied_fact_corrections.map((fc) => (
                  <li key={fc.field}>
                    <code>{fc.field}</code>: {String(fc.previous_value ?? "ไม่ระบุ")} →{" "}
                    <strong>{String(fc.updated_value ?? "ไม่ระบุ")}</strong>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {guidance.triggered_conditional_attachments &&
          guidance.triggered_conditional_attachments.length > 0 ? (
            <div>
              <strong>เงื่อนไขเอกสารประกอบเพิ่มเติมที่เข้าเกณฑ์แล้ว (Triggered Conditional Attachments):</strong>
              <ul style={{ margin: "4px 0 0 18px", padding: 0 }}>
                {guidance.triggered_conditional_attachments.map((tr) => (
                  <li key={tr.code}>
                    <code>{tr.row_id}</code> ({tr.code}): {tr.reason}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* Next Step */}
      <div
        data-testid="b03-next-step"
        style={{
          background: "#0f291e",
          border: "1px solid #16a34a",
          padding: "10px 12px",
          fontSize: "13px",
        }}
      >
        <div style={{ fontSize: "11px", color: "#86efac", fontWeight: 700, marginBottom: "2px" }}>
          ขั้นตอนถัดไป (NEXT STEP · {guidance.next_step.step_id})
        </div>
        <div style={{ fontWeight: 800, color: "#f0fdf4" }}>{guidance.next_step.title_th}</div>
        <div style={{ color: "#bbf7d0", fontSize: "12px", marginTop: "4px" }}>
          {guidance.next_step.summary_th}
        </div>
      </div>

      {/* Visually Separated Columns: Legal Requirements vs DBD Filing Instructions & Official Forms */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
          gap: "12px",
        }}
      >
        {/* Column 1: Legal Requirements (STATUTE & BINDING_REGISTRAR_RULE) */}
        <section
          data-testid="b03-legal-requirements-section"
          style={{
            background: "#111827",
            border: "1px solid #4f46e5",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          <div style={{ fontSize: "13px", fontWeight: 800, color: "#a5b4fc" }}>
            ข้อกำหนดตามกฎหมายและระเบียบที่มีผลผูกพัน — Legal Requirements (
            {guidance.legal_requirements.length})
          </div>
          <div style={{ fontSize: "11px", color: "#94a3b8" }}>
            แยกเฉพาะระดับ <code>STATUTE</code> และ <code>BINDING_REGISTRAR_RULE</code>
          </div>
          {guidance.legal_requirements.length === 0 ? (
            <div style={{ fontSize: "12px", color: "#9ca3af" }}>
              ไม่มีรายการข้อกำหนดกฎหมายที่เปิดใช้งานสำหรับเงื่อนไขนี้
            </div>
          ) : (
            <ul style={{ margin: 0, paddingLeft: "16px", display: "flex", flexDirection: "column", gap: "8px", fontSize: "12px" }}>
              {guidance.legal_requirements.map((item) => (
                <li key={item.row_id} style={{ color: "#e5e7eb" }}>
                  <span style={{ color: "#c7d2fe", fontWeight: 700 }}>
                    [{item.authority_tier} · {item.row_id}]
                  </span>{" "}
                  {item.summary}{" "}
                  <span style={{ color: "#9ca3af", fontSize: "11px" }}>
                    (มีผล {item.effective_date || "N/A"} · <code>{item.passage_id}</code> ·{" "}
                    <a
                      href={item.official_url}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: "#60a5fa", textDecoration: "underline" }}
                    >
                      แหล่งอ้างอิงทางการ ↗
                    </a>
                    )
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Column 2: DBD Filing Instructions & Official Forms (PROCEDURAL_GUIDANCE & OFFICIAL_FORM) */}
        <section
          data-testid="b03-dbd-instructions-section"
          style={{
            background: "#111827",
            border: "1px solid #0d9488",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          <div style={{ fontSize: "13px", fontWeight: 800, color: "#5eead4" }}>
            คำแนะนำการยื่นและแบบฟอร์มทางการ — DBD Filing Instructions &amp; Official Forms (
            {guidance.dbd_filing_instructions_and_forms.length})
          </div>
          <div style={{ fontSize: "11px", color: "#94a3b8" }}>
            แยกเฉพาะระดับ <code>PROCEDURAL_GUIDANCE</code> และ <code>OFFICIAL_FORM</code>
          </div>
          {guidance.dbd_filing_instructions_and_forms.length === 0 ? (
            <div style={{ fontSize: "12px", color: "#9ca3af" }}>
              ไม่มีแบบฟอร์มหรือคำแนะนำขั้นตอนเพิ่มเติมในคำถามนี้
            </div>
          ) : (
            <ul style={{ margin: 0, paddingLeft: "16px", display: "flex", flexDirection: "column", gap: "8px", fontSize: "12px" }}>
              {guidance.dbd_filing_instructions_and_forms.map((item) => (
                <li key={item.row_id} style={{ color: "#e5e7eb" }}>
                  <span style={{ color: "#99f6e4", fontWeight: 700 }}>
                    [{item.authority_tier} · {item.row_id}]
                  </span>{" "}
                  {item.summary}{" "}
                  <span style={{ color: "#9ca3af", fontSize: "11px" }}>
                    (มีผล {item.effective_date || "N/A"} · <code>{item.passage_id}</code> ·{" "}
                    <a
                      href={item.official_url}
                      target="_blank"
                      rel="noreferrer"
                      style={{ color: "#2dd4bf", textDecoration: "underline" }}
                    >
                      แบบฟอร์ม/ลิงก์ทางการ ↗
                    </a>
                    )
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Combined vs Separate Filing Comparison */}
      <div
        style={{
          background: "#11151c",
          border: "1px solid #334155",
          padding: "10px 12px",
          fontSize: "12px",
          display: "flex",
          flexDirection: "column",
          gap: "6px",
        }}
      >
        <strong style={{ color: "#cbd5e1" }}>
          เปรียบเทียบเส้นทางการยื่น (Selected: {guidance.filing_route_comparison.selected_route})
        </strong>
        <div>
          <strong style={{ color: "#93c5fd" }}>ยื่นวันเดียวกัน (§1111/1):</strong>{" "}
          {guidance.filing_route_comparison.combined_same_day_summary_th}
        </div>
        <div>
          <strong style={{ color: "#c4b5fd" }}>แยกยื่น (Separate):</strong>{" "}
          {guidance.filing_route_comparison.separate_route_summary_th}
        </div>
      </div>

      {/* Official Links Footer */}
      {guidance.official_links.length > 0 ? (
        <div style={{ fontSize: "11.5px", color: "#94a3b8" }}>
          <strong>ลิงก์แหล่งข้อมูลทางการ ({guidance.official_links.length}):</strong>{" "}
          {guidance.official_links.slice(0, 12).map((l, idx) => (
            <React.Fragment key={`${l.row_id}-${idx}`}>
              {idx > 0 ? " · " : ""}
              <a
                href={l.url}
                target="_blank"
                rel="noreferrer"
                style={{ color: "#60a5fa", textDecoration: "underline" }}
              >
                {l.row_id} ({l.authority_tier}) ↗
              </a>
            </React.Fragment>
          ))}
        </div>
      ) : null}
    </div>
  );
}
