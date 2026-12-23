# Ended Enrolments are kept, not deleted

When a **Refund Request** is Approved, the learner's **Enrolment** is marked Ended rather than deleted. Deleting the row would be simpler, but it would drop refunded learners from instructor student lists and history, and lose the record that they were ever enrolled. Every check that asks "is this learner enrolled?" must therefore ignore Ended Enrolments.

## Consequences

- Buying the course again, or claiming a **Seat** in it, makes the same Enrolment active again rather than creating a new one, so the learner's lesson progress and **Watch Time** carry on where they stopped.
- Lesson progress and **Watch Time** are never removed on a refund. With no active Enrolment the learner cannot see the course, so the data is harmless, and it is the evidence behind the **Platform Admin**'s decision.
