"use client";

import React from "react";
import type {
  AmendmentStructuredGuidance,
  AmendmentWorkbenchContext,
} from "@/core/knowledge/contracts";

export interface B03AmendmentPreset {
  id: string;
  labelTh: string;
  questionTh: string;
  asOfDate: string;
  context: AmendmentWorkbenchContext;
}

export const B03_AMENDMENT_PRESETS: readonly B03AmendmentPreset[] = [
  {
    id: "S2-01A",
    labelTh: "S2-01A · แต่งตั้งกรรมการไทยเพิ่ม 1 คน (อำนาจลงนามคงเดิม)",
    questionTh:
      "บริษัทจำกัดไทยมีกรรมการคนไทย 2 คน ต้องการแต่งตั้งกรรมการคนไทยเข้าใหม่เพิ่มอีก 1 คน (ขยายจำนวนกรรมการ ไม่ใช่แทนตำแหน่งว่าง) โดยคงอำนาจกรรมการลงนามผูกพันบริษัทและตราประทับไว้ตามเดิมทุกประการ ต้องประชุมอะไร ยื่นแบบพิมพ์และเอกสารใดบ้าง ภายในกี่วัน และค่าธรรมเนียมเท่าไร",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      requested_action: "director_or_signing_amendment",
      as_of_date: "2026-12-01",
      amendment_facts: {
        amendment_type: "director_change",
        director_change_subtype: "add_new_director",
        has_incoming_director: true,
        incoming_director_nationality: "thai",
        incoming_director_has_signing_power: false,
        signing_authority_changed: false,
        company_seal_changed: false,
        previous_authorized_signatories_all_thai: true,
        proposed_authorized_signatories_include_foreigner: false,
        existing_registered_signatory_will_sign_application: true,
      },
    },
  },
  {
    id: "S2-02A",
    labelTh: "S2-02A · แก้ไขอำนาจกรรมการ/ยกเลิกตรา (รายชื่อกรรมการคงเดิม)",
    questionTh:
      "บริษัทมีกรรมการคนไทย 3 คนเท่าเดิม (ไม่มีกรรมการเข้าใหม่หรือลาออก) ต้องการแก้ไขอำนาจกรรมการจากเดิม 'กรรมการหนึ่งคนลงลายมือชื่อและประทับตรา' เป็น 'กรรมการสองในสามคนลงลายมือชื่อร่วมกันโดยไม่ต้องประทับตรา' ใครเป็นผู้ลงลายมือชื่อในคำขอ บอจ.1/บอจ.4 และต้องใช้แบบ ก. หรือไม่",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      requested_action: "director_or_signing_amendment",
      as_of_date: "2026-12-01",
      amendment_facts: {
        amendment_type: "signing_authority_change",
        has_incoming_director: false,
        signing_authority_changed: true,
        company_seal_changed: true,
        previous_signing_rule: "กรรมการหนึ่งคนลงลายมือชื่อและประทับตรา",
        proposed_signing_rule: "กรรมการสองในสามคนลงลายมือชื่อร่วมกันโดยไม่ต้องประทับตรา",
        previous_authorized_signatories_all_thai: true,
        proposed_authorized_signatories_include_foreigner: false,
        existing_registered_signatory_will_sign_application: true,
      },
    },
  },
  {
    id: "S2-05A",
    labelTh: "S2-05A · ย้ายสำนักงานใหญ่ภายในจังหวัดเดียวกัน (2 นิติบุคคลเดิม)",
    questionTh:
      "บริษัทย้ายสำนักงานแห่งใหญ่จากเขตวัฒนา กรุงเทพมหานคร ไปยังเขตปทุมวัน กรุงเทพมหานคร (ที่ตั้งใหม่มีนิติบุคคลจดทะเบียนอยู่แล้ว 2 แห่ง) ต้องลงมติพิเศษแก้ไขหนังสือบริคณห์สนธิหรือไม่ ต้องใช้แบบพิมพ์อะไรบ้าง",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      requested_action: "head_office_move",
      as_of_date: "2026-12-01",
      amendment_facts: {
        amendment_type: "head_office_move_same_province",
        old_province: "Bangkok",
        new_province: "Bangkok",
        province_changed: false,
        proposed_address_existing_registered_entities_count: 2,
        existing_registered_signatory_will_sign_application: true,
      },
    },
  },
  {
    id: "S2-05B",
    labelTh: "S2-05B · ย้ายสำนักงานใหญ่ข้ามจังหวัด (กรุงเทพฯ → เชียงใหม่)",
    questionTh:
      "บริษัทย้ายสำนักงานแห่งใหญ่จากกรุงเทพมหานครไปจังหวัดเชียงใหม่ (ที่ตั้งใหม่มีนิติบุคคลจดทะเบียนอยู่แล้ว 1 แห่ง บริษัทมีหุ้นชนิดระบุชื่อทั้งหมด และข้อบังคับไม่ได้กำหนดให้ลงหนังสือพิมพ์) ต้องใช้มติแบบใด ส่งคำบอกกล่าวกี่วัน และใช้แบบพิมพ์/อากรแสตมป์อะไรบ้าง",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      requested_action: "head_office_move",
      as_of_date: "2026-12-01",
      amendment_facts: {
        amendment_type: "head_office_move_cross_province",
        old_province: "Bangkok",
        new_province: "Chiang Mai",
        province_changed: true,
        proposed_address_existing_registered_entities_count: 1,
        existing_registered_signatory_will_sign_application: true,
      },
    },
  },
];

export function B03AmendmentContextForm({
  value,
  onChange,
  onSelectPreset,
}: {
  value: AmendmentWorkbenchContext;
  onChange: (next: AmendmentWorkbenchContext) => void;
  onSelectPreset: (preset: B03AmendmentPreset) => void;
}) {
  const af = value.amendment_facts ?? {};
  const patchFacts = (patch: Partial<NonNullable<AmendmentWorkbenchContext["amendment_facts"]>>) =>
    onChange({ ...value, amendment_facts: { ...af, ...patch } });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "12px" }}>
      <div style={{ fontWeight: 700, color: "#93c5fd" }}>
        ตัวอย่างโจทย์ทดสอบ Slice 2 (Thai Private-Company Amendments · S2)
      </div>
      {B03_AMENDMENT_PRESETS.map((p) => (
        <button
          key={p.id}
          type="button"
          onClick={() => onSelectPreset(p)}
          style={{
            textAlign: "left",
            background: "#0f172a",
            color: "#e2e8f0",
            border: "1px solid #334155",
            padding: "7px 9px",
            fontSize: "11px",
            cursor: "pointer",
          }}
        >
          {p.labelTh}
        </button>
      ))}
      <label style={{ color: "#cbd5e1" }}>
        ประเภทคำขอแก้ไข:
        <select
          value={value.requested_action ?? "director_or_signing_amendment"}
          onChange={(e) =>
            onChange({
              ...value,
              requested_action: e.target.value as AmendmentWorkbenchContext["requested_action"],
            })
          }
          style={{ width: "100%", background: "#0b0d10", color: "#f8fafc", padding: "5px", marginTop: "3px" }}
        >
          <option value="director_or_signing_amendment">เปลี่ยนแปลงกรรมการ / อำนาจกรรมการ</option>
          <option value="head_office_move">ย้ายที่ตั้งสำนักงานแห่งใหญ่</option>
          <option value="new_company_formation">จัดตั้งบริษัทใหม่ (Out of scope S2)</option>
          <option value="capital_increase_or_reduction">เพิ่มทุน / ลดทุน (Out of scope S2)</option>
        </select>
      </label>
      <label style={{ color: "#cbd5e1" }}>
        จำนวนนิติบุคคลที่จดทะเบียนอยู่แล้ว ณ ที่ตั้งสำนักงานใหม่ (เว้นว่าง = ไม่ทราบ):
        <input
          type="number"
          min={0}
          value={af.proposed_address_existing_registered_entities_count ?? ""}
          onChange={(e) =>
            patchFacts({
              proposed_address_existing_registered_entities_count:
                e.target.value === "" ? null : Number(e.target.value),
            })
          }
          style={{ width: "100%", background: "#0b0d10", color: "#f8fafc", padding: "5px", marginTop: "3px" }}
        />
      </label>
    </div>
  );
}

export function B03AmendmentGuidancePanel({ guidance }: { guidance: AmendmentStructuredGuidance }) {
  return (
    <div
      data-testid="b03-amendment-guidance-panel"
      style={{
        border: "1px solid #0284c7",
        background: "#0c1524",
        padding: "12px",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        fontSize: "12px",
      }}
    >
      <div style={{ fontWeight: 800, color: "#38bdf8" }}>
        B03-S2 Structured Amendment Guidance · Verdict: {guidance.guardrail_verdict} · Checklist:{" "}
        {guidance.checklist.length}
      </div>
      <div>
        <strong>Company Signing Authority:</strong>{" "}
        {guidance.authority_vs_filer_distinction.company_signing_authority_summary_th}
      </div>
      <div>
        <strong>Application Filer (Cl. 83):</strong>{" "}
        {guidance.authority_vs_filer_distinction.application_filer_rule_summary_th}
      </div>
      <div style={{ color: "#94a3b8" }}>{guidance.guidance_only_boundary.notice_th}</div>
    </div>
  );
}
