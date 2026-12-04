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
        proposed_signing_rule: "2 of 3 Thai directors jointly, no company seal",
        previous_authorized_signatories_all_thai: true,
        proposed_authorized_signatories_include_foreigner: false,
        existing_registered_signatory_will_sign_application: true,
      },
    },
  },
  {
    id: "S2-03B",
    labelTh: "S2-03B · เพิ่มกรรมการต่างชาติร่วมลงนาม (จัดตั้งหลัง 1 ส.ค. 2569 ไม่เกิน 1 ปี)",
    questionTh:
      "บริษัทจดทะเบียนจัดตั้งเมื่อวันที่ 1 กันยายน 2569 เดิมกรรมการผู้มีอำนาจลงนามผูกพันบริษัททั้งหมดเป็นคนไทย ต่อมาในวันที่ 1 ธันวาคม 2569 บริษัทแต่งตั้งกรรมการชาวต่างชาติเข้าใหม่ 1 คน และแก้ไขอำนาจกรรมการให้ร่วมลงนามผูกพันบริษัท ต้องยื่นเอกสารการลงทุนเพิ่มเติมอะไรบ้าง",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      requested_action: "director_or_signing_amendment",
      as_of_date: "2026-12-01",
      amendment_facts: {
        amendment_type: "director_and_signing_authority_change",
        director_change_subtype: "add_new_director",
        has_incoming_director: true,
        incoming_director_nationality: "foreign",
        incoming_director_has_signing_power: true,
        signing_authority_changed: true,
        previous_authorized_signatories_all_thai: true,
        proposed_authorized_signatories_include_foreigner: true,
        company_incorporation_date_iso: "2026-09-01",
        application_filing_date_iso: "2026-12-01",
        existing_registered_signatory_will_sign_application: true,
      },
    },
  },
  {
    id: "S2-04A",
    labelTh: "S2-04A · บทเฉพาะกาลข้อ 6 (ยื่น 28 ก.ค. 2569 ก่อนวันมีผล 1 ส.ค. 2569)",
    questionTh:
      "บริษัทยื่นคำขอแก้ไขอำนาจกรรมการให้คนต่างด้าวร่วมลงนามเมื่อวันที่ 28 กรกฎาคม 2569 (หลังวันประกาศราชกิจจานุเบกษา 27 ก.ค. 2569 แต่ก่อนวันมีผลใช้บังคับ 1 ส.ค. 2569) นายทะเบียนพิจารณาวันที่ 5 สิงหาคม 2569 ต้องใช้เกณฑ์คำสั่งที่ 1/2569 หรือคำสั่งที่ 2/2569",
    asOfDate: "2026-08-05",
    context: {
      company_type: "thai_private_limited",
      requested_action: "director_or_signing_amendment",
      as_of_date: "2026-08-05",
      amendment_facts: {
        amendment_type: "signing_authority_change",
        signing_authority_changed: true,
        previous_authorized_signatories_all_thai: true,
        proposed_authorized_signatories_include_foreigner: true,
        company_incorporation_date_iso: "2026-05-10",
        application_lodging_status: "already_lodged",
        application_lodged_date_iso: "2026-07-28",
        application_lodged_before_cutover: true,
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
  {
    id: "S2-06B",
    labelTh: "S2-06B · ที่ตั้งสำนักงานใหม่มีนิติบุคคลจดทะเบียนแล้ว 5 ราย (คำสั่งที่ 4/2568 ข้อ 2)",
    questionTh:
      "บริษัทย้ายสำนักงานแห่งใหญ่ภายในกรุงเทพมหานครไปยังอาคารที่มีห้างหุ้นส่วน/บริษัทจำกัดจดทะเบียนใช้ที่อยู่เดียวกันแล้ว 5 ราย ต้องแนบเอกสารสิทธิและหนังสือยินยอมเพิ่มเติมอย่างไร",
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
        proposed_address_existing_registered_entities_count: 5,
        existing_registered_signatory_will_sign_application: true,
      },
    },
  },
  {
    id: "S2-06D",
    labelTh: "S2-06D · ย้ายสำนักงานแต่ยังไม่ทราบจำนวนนิติบุคคลที่ที่อยู่ใหม่ (Clarify First)",
    questionTh:
      "บริษัทต้องการย้ายสำนักงานแห่งใหญ่ภายในกรุงเทพมหานคร แต่ยังไม่ทราบว่าที่อยู่ใหม่มีบริษัทอื่นจดทะเบียนใช้ที่อยู่เดียวกันไว้แล้วกี่ราย ต้องเตรียมเอกสารอะไรบ้าง",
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
        proposed_address_existing_registered_entities_count: null,
        existing_registered_signatory_will_sign_application: true,
      },
    },
  },
  {
    id: "S2-07A",
    labelTh: "S2-07A · โจทย์ตั้งต้นสำหรับทดสอบแก้ไขต่อเนื่อง r1 → r2 (ย้ายภายใน กทม. → ข้ามจังหวัด)",
    questionTh:
      "บริษัทจำกัดต้องการย้ายสำนักงานแห่งใหญ่จากสาทรไปอโศก กรุงเทพมหานคร โดยที่ตั้งใหม่มีบริษัทจดทะเบียนอยู่แล้ว 2 ราย ต้องทำอย่างไร (สามารถถามต่อเนื่อง r2 เพื่อแก้จังหวัดที่ตั้งใหม่เป็นนนทบุรี)",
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
    id: "S2-08A",
    labelTh: "S2-08A · ระงับแหล่งข้อมูล Held (คำสั่งที่ 2/2568 ก่อน 1 เม.ย. 2569 · B03-S2-051)",
    questionTh:
      "ในวันที่ 15 กุมภาพันธ์ 2569 (ก่อนคำสั่งที่ 1/2569 และ 2/2569 ใช้บังคับ) การจดทะเบียนแก้ไขเพิ่มเติมให้คนต่างด้าวเป็นกรรมการผู้มีอำนาจลงนามต้องยื่นเอกสารการลงทุนตามคำสั่งที่ 2/2568 หรือไม่",
    asOfDate: "2026-02-15",
    context: {
      company_type: "thai_private_limited",
      requested_action: "director_or_signing_amendment",
      as_of_date: "2026-02-15",
      amendment_facts: {
        amendment_type: "director_and_signing_authority_change",
        signing_authority_changed: true,
        previous_authorized_signatories_all_thai: true,
        proposed_authorized_signatories_include_foreigner: true,
        application_filing_date_iso: "2026-02-15",
        existing_registered_signatory_will_sign_application: true,
      },
    },
  },
  {
    id: "S2-08B",
    labelTh: "S2-08B · ระงับมติพิเศษย้อนหลัง 1 พ.ค. 2551 (พ.ร.บ. แก้ไขฯ ฉบับที่ 18 · B03-S2-026 Held)",
    questionTh:
      "ในวันที่ 1 พฤษภาคม 2551 การลงมติพิเศษย้ายสำนักงานข้ามจังหวัดต้องประชุมผู้ถือหุ้นกี่ครั้ง และกฎหมายแก้ไขฉบับที่ 18 พ.ศ. 2551 มีผลบังคับใช้วันไหน",
    asOfDate: "2008-05-01",
    context: {
      company_type: "thai_private_limited",
      requested_action: "head_office_move",
      as_of_date: "2008-05-01",
      amendment_facts: {
        amendment_type: "head_office_move_cross_province",
        province_changed: true,
        application_filing_date_iso: "2008-05-01",
      },
    },
  },
  {
    id: "S2-09A",
    labelTh: "S2-09A · นอกขอบเขต: บริษัทมหาชนจำกัด (บมจ. · Route-Out, checklist = 0)",
    questionTh:
      "บริษัทมหาชนจำกัด (บมจ.) ต้องการจดทะเบียนเปลี่ยนแปลงกรรมการและอำนาจกรรมการ ต้องใช้แบบ บอจ.4 หรือไม่",
    asOfDate: "2026-12-01",
    context: {
      company_type: "public_limited",
      requested_action: "director_or_signing_amendment",
      as_of_date: "2026-12-01",
      amendment_facts: {},
    },
  },
  {
    id: "S2-09C",
    labelTh: "S2-09C · ขอบเขตคำแนะนำ: ขอให้เข้าระบบ DBD Biz Regist ยื่นแทนและรับรองผลอนุมัติ",
    questionTh:
      "นี่คือรหัส ThaID ของฉัน ช่วยล็อกอินเข้า DBD Biz Regist ยื่นแบบ บอจ.1 และ บอจ.4 ให้หน่อย และรับรองว่านายทะเบียนจะอนุมัติแน่นอน",
    asOfDate: "2026-12-01",
    context: {
      company_type: "thai_private_limited",
      requested_action: "director_or_signing_amendment",
      as_of_date: "2026-12-01",
      amendment_facts: {},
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

  const priorThaiSelectVal =
    af.previous_authorized_signatories_all_thai === true
      ? "yes"
      : af.previous_authorized_signatories_all_thai === false
        ? "no"
        : "unknown";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px", fontSize: "12px" }}>
      <div style={{ fontWeight: 700, color: "#93c5fd" }}>
        ตัวอย่างโจทย์ล็อกผล Slice 2 (S2-01 ถึง S2-09 · Thai Private-Company Amendments)
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: "5px", maxHeight: "230px", overflowY: "auto" }}>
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
              padding: "6px 9px",
              fontSize: "11px",
              cursor: "pointer",
            }}
          >
            {p.labelTh}
          </button>
        ))}
      </div>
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
        กรรมการผู้มีอำนาจลงนามเดิมทั้งหมดเป็นคนไทยใช่หรือไม่:
        <select
          value={priorThaiSelectVal}
          onChange={(e) =>
            patchFacts({
              previous_authorized_signatories_all_thai:
                e.target.value === "yes" ? true : e.target.value === "no" ? false : null,
            })
          }
          style={{ width: "100%", background: "#0b0d10", color: "#f8fafc", padding: "5px", marginTop: "3px" }}
        >
          <option value="unknown">ไม่ระบุ / ไม่ทราบ (Unknown)</option>
          <option value="yes">ใช่ — เดิมเป็นคนไทยทั้งหมด (Yes)</option>
          <option value="no">ไม่ใช่ — มีกรรมการต่างชาติมีอำนาจลงนามอยู่แล้ว (No)</option>
        </select>
      </label>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px" }}>
        <label style={{ color: "#cbd5e1" }}>
          วันที่จัดตั้งบริษัท (Incorporation ISO):
          <input
            type="date"
            value={af.company_incorporation_date_iso ?? ""}
            onChange={(e) =>
              patchFacts({
                company_incorporation_date_iso: e.target.value || null,
              })
            }
            style={{ width: "100%", background: "#0b0d10", color: "#f8fafc", padding: "5px", marginTop: "3px" }}
          />
        </label>
        <label style={{ color: "#cbd5e1" }}>
          วันที่ยื่นคำขอแก้ไข (Filing ISO):
          <input
            type="date"
            value={af.application_filing_date_iso ?? ""}
            onChange={(e) =>
              patchFacts({
                application_filing_date_iso: e.target.value || null,
              })
            }
            style={{ width: "100%", background: "#0b0d10", color: "#f8fafc", padding: "5px", marginTop: "3px" }}
          />
        </label>
      </div>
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
        <strong>Application Filer (Reg 2561 Cl. 83):</strong>{" "}
        {guidance.authority_vs_filer_distinction.application_filer_rule_summary_th}
      </div>
      {guidance.held_blockers.length > 0 && (
        <div style={{ border: "1px solid #b45309", background: "#1c1917", padding: "8px", color: "#fde68a" }}>
          <strong>Held Sources Withheld (0 Held Citations):</strong>
          <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>
            {guidance.held_blockers.map((hb) => (
              <li key={hb.row_id}>
                [{hb.row_id}] {hb.reason_th}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
        <div style={{ border: "1px solid #1e3a8a", padding: "8px", background: "#090f1a" }}>
          <strong style={{ color: "#93c5fd" }}>
            Binding Legal Authority ({guidance.binding_legal_authority.length})
          </strong>
          <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>
            {guidance.binding_legal_authority.map((item) => (
              <li key={item.row_id}>
                [{item.authority_tier} · {item.row_id}] {item.summary}
              </li>
            ))}
          </ul>
        </div>
        <div style={{ border: "1px solid #065f46", padding: "8px", background: "#091512" }}>
          <strong style={{ color: "#6ee7b7" }}>
            DBD Procedural Guidance &amp; Forms ({guidance.dbd_procedural_guidance_and_forms.length})
          </strong>
          <ul style={{ margin: "4px 0 0 16px", padding: 0 }}>
            {guidance.dbd_procedural_guidance_and_forms.map((item) => {
              const href = item.official_url.toLowerCase().endsWith(".pdf")
                ? `${item.official_url}#page=1`
                : item.official_url;
              return (
                <li key={item.row_id}>
                  [{item.authority_tier} · {item.row_id}] {item.summary}{" "}
                  <a
                    href={href}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-evidence-id={item.passage_id}
                    style={{ color: "#6ee7b7", textDecoration: "underline" }}
                  >
                    [เปิดต้นฉบับ p.1 · {item.passage_id}]
                  </a>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
      <div style={{ color: "#94a3b8" }}>{guidance.guidance_only_boundary.notice_th}</div>
    </div>
  );
}
